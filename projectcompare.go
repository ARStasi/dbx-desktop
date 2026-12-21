package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"dbx-desktop/internal/discovery"
	"github.com/databricks/databricks-sdk-go/service/catalog"
	"github.com/databricks/databricks-sdk-go/service/compute"
	"github.com/databricks/databricks-sdk-go/service/jobs"
	"github.com/databricks/databricks-sdk-go/service/pipelines"
)

type CompareRequest struct {
	ProjectID string             `json:"projectId"`
	Stage     string             `json:"stage"`
	Identity  discovery.Identity `json:"identity"`
	Kind      string             `json:"kind"`
	Resource  string             `json:"resource"`
	Root      string             `json:"root"`
}

type CompareSnapshot struct {
	Fields     map[string]string `json:"fields"`
	Unknown    []string          `json:"unknown"`
	Source     string            `json:"source"`
	FetchedAt  int64             `json:"fetchedAt"`
	DeployedAt int64             `json:"deployedAt"`
	Revision   string            `json:"revision"`
}

func projectPath(path, root string) string {
	if p := strings.TrimRight(root, "/"); p != "" && strings.HasPrefix(path, p+"/") {
		return "./" + strings.TrimPrefix(path, p+"/")
	}
	return path
}

func clusterShape(c *compute.ClusterSpec) string {
	if c == nil {
		return ""
	}
	return fmt.Sprintf("%s · %s · %s · workers %d · autoscale %s", c.SparkVersion, c.NodeTypeId, c.DataSecurityMode, c.NumWorkers, comparisonJSON(c.Autoscale))
}
func comparisonJSON(v any) string { b, _ := json.Marshal(v); return string(b) }

// Only explicitly selected structural fields reach the bridge. In particular,
// IDs, parameter values, cluster environment variables and run data do not.
func projectJobFields(j *jobs.JobSettings, root string) map[string]string {
	fields := map[string]string{"Schedule": jobSchedule(j.Schedule), "Concurrency": strconv.Itoa(j.MaxConcurrentRuns), "Timeout": strconv.Itoa(j.TimeoutSeconds)}
	for _, c := range j.JobClusters {
		fields["Compute / "+c.JobClusterKey] = clusterShape(c.NewCluster)
	}
	for _, task := range j.Tasks {
		key := "Task / " + task.TaskKey
		var deps []string
		for _, dep := range task.DependsOn {
			deps = append(deps, dep.TaskKey+" "+dep.Outcome)
		}
		sort.Strings(deps)
		fields[key+" / dependencies"] = strings.Join(deps, ", ")
		fields[key+" / run policy"] = fmt.Sprintf("%s · retries %d · timeout %d", task.RunIf, task.MaxRetries, task.TimeoutSeconds)
		mode := task.JobClusterKey
		if task.ExistingClusterId != "" {
			mode = "existing cluster"
		} else if task.NewCluster != nil {
			mode = clusterShape(task.NewCluster)
		} else if task.SqlTask != nil {
			mode = "SQL warehouse"
		}
		fields[key+" / compute"] = mode
		switch {
		case task.NotebookTask != nil:
			fields[key] = "Notebook " + projectPath(task.NotebookTask.NotebookPath, root)
		case task.SparkPythonTask != nil:
			fields[key] = "Python " + projectPath(task.SparkPythonTask.PythonFile, root)
		case task.PipelineTask != nil:
			fields[key] = "Pipeline"
		case task.SqlTask != nil:
			fields[key] = "SQL"
		default:
			var obj map[string]any
			_ = json.Unmarshal([]byte(comparisonJSON(task)), &obj)
			fields[key] = "Other"
			for k := range obj {
				if strings.HasSuffix(k, "_task") {
					fields[key] = k
					break
				}
			}
		}
	}
	return fields
}

func projectPipelineFields(p *pipelines.PipelineSpec, root string) map[string]string {
	fields := map[string]string{"Channel": p.Channel, "Edition": p.Edition, "Photon": strconv.FormatBool(p.Photon), "Continuous": strconv.FormatBool(p.Continuous), "Serverless": strconv.FormatBool(p.Serverless), "Trigger": comparisonJSON(p.Trigger)}
	for _, c := range p.Clusters {
		fields["Compute / "+c.Label] = fmt.Sprintf("%s · workers %d · autoscale %s", c.NodeTypeId, c.NumWorkers, comparisonJSON(c.Autoscale))
	}
	for i, l := range p.Libraries {
		k := "Library " + strconv.Itoa(i+1)
		switch {
		case l.Notebook != nil:
			fields[k] = "Notebook " + projectPath(l.Notebook.Path, root)
		case l.File != nil:
			fields[k] = "File " + projectPath(l.File.Path, root)
		case l.Glob != nil:
			fields[k] = "Glob " + projectPath(l.Glob.Include, root)
		default:
			fields[k] = "Unsupported library"
		}
	}
	return fields
}

// CompareStage reads one explicitly mapped resource. Only successful complete
// snapshots may participate in an absence classification.
func (s *ProjectService) CompareStage(ctx context.Context, r CompareRequest) (CompareSnapshot, error) {
	var out CompareSnapshot
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	d, err := s.loadProjectConfig(r.ProjectID)
	if err != nil {
		return out, err
	}
	st, ok := findStage(d.Pipeline, r.Stage)
	id := r.Identity
	if !ok || id.Profile == "" || id.WorkspaceID == "" || d.StageProfiles[st.Name] != id.Profile {
		return out, errors.New("verify the bound stage and workspace ID")
	}
	cfg, err := s.ws.profile(id.Profile)
	if err != nil || st.Host != "" && normalizeHost(st.Host) != normalizeHost(cfg.Host) {
		return out, errors.New("stage host does not match this profile")
	}
	view := map[string]string{"job": "jobs", "pipeline": "jobs", "notebook": "notebooks", "secrets": "secrets"}[r.Kind]
	if view == "" {
		return out, errors.New("unknown comparison kind")
	}
	c, err := s.ws.verifiedClient(ctx, id.Profile, id.User, id.WorkspaceID, view)
	if err != nil {
		return out, err
	}
	out.Fields = map[string]string{}
	switch r.Kind {
	case "job":
		jid, e := runID(r.Resource)
		if e != nil {
			return out, e
		}
		job, e := c.jobs.Get(ctx, jobs.GetJobRequest{JobId: jid})
		if e != nil || job.JobId != jid || job.Settings == nil || job.HasMore || job.NextPageToken != "" {
			return out, errors.New("job inaccessible, incomplete or missing")
		}
		out.Fields = projectJobFields(job.Settings, r.Root)
	case "pipeline":
		if !pipelineID.MatchString(r.Resource) {
			return out, errors.New("enter a pipeline ID")
		}
		p, e := c.pipelines.GetByPipelineId(ctx, r.Resource)
		if e != nil || p.PipelineId != r.Resource || p.Spec == nil {
			return out, errors.New("pipeline inaccessible, incomplete or missing")
		}
		out.Fields = projectPipelineFields(p.Spec, r.Root)
	case "notebook":
		if !strings.HasPrefix(r.Resource, "/") {
			return out, errors.New("choose a full workspace notebook path")
		}
		src, obj, _, e := downloadNotebook(ctx, c, r.Resource)
		if e != nil || obj.Path != r.Resource || !strings.HasPrefix(src, "# Databricks notebook source") {
			return out, errors.New("source unavailable or unsupported, select a Python source notebook")
		}
		out.Source = src
	case "secrets":
		vars := map[string]string{"catalog": st.Catalog, "schema": st.Schema}
		for key, v := range st.Variables {
			vars[key] = v
		}
		vars["stage.catalog"] = vars["catalog"]
		vars["stage.schema"] = vars["schema"]
		entries, e := NewSecretService(s.ws).ProjectSecrets(d.Entry.Path, vars)
		if e != nil {
			return out, e
		}
		if len(entries) > 100 {
			return out, errors.New("more than 100 secret references, narrow the manifest")
		}
		meta, e := s.ws.store.Meta(id.Profile)
		if e != nil {
			return out, e
		}
		prefs, e := s.ws.store.Catalogs(id.Profile)
		if e != nil {
			return out, e
		}
		if slices.Contains(meta.Visibility.HiddenViews, "secrets") {
			return out, errors.New("secrets hidden")
		}
		available := make([]bool, len(entries))
		sem := make(chan struct{}, 8)
		var swg sync.WaitGroup
		for i, entry := range entries {
			if entry.ResolvedFullName == "" || strings.Contains(entry.ResolvedFullName, "${") || !discovery.Visible(entry.ResolvedCatalog, meta, prefs) {
				continue
			}
			swg.Add(1)
			go func(idx int, fullName string) {
				defer swg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				if _, e := c.secretsUC.GetSecret(ctx, catalog.GetSecretRequest{FullName: fullName, IncludeValue: false}); e == nil {
					available[idx] = true
				}
			}(i, entry.ResolvedFullName)
		}
		swg.Wait()
		for i, entry := range entries {
			name := fmt.Sprintf("Reference %d · %s", i+1, entry.EnvVar)
			if available[i] {
				out.Fields[name] = "Metadata available"
			} else {
				out.Fields[name] = "Unknown"
				out.Unknown = append(out.Unknown, name)
			}
		}
	}
	for _, ev := range s.history(r.ProjectID, r.Stage) {
		if ev.Name == "@deploy" && ev.Status == "passed" && ev.Profile == id.Profile && ev.WorkspaceID == id.WorkspaceID && ev.Target == st.Target {
			out.DeployedAt = ev.At
			out.Revision = ev.Digest
			break
		}
	}
	out.FetchedAt = time.Now().UnixMilli()
	return out, nil
}
