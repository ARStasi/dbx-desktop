package projects

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

// ListResources discovers all Lakeflow Jobs and Pipelines defined in
// resources/*.yml (and inline inside databricks.yml).
func ListResources(root string) (ResourceInventory, error) {
	inv := ResourceInventory{
		Jobs:      []JobResource{},
		Pipelines: []PipelineResource{},
	}

	var files []string
	resDir := filepath.Join(root, "resources")
	if entries, err := os.ReadDir(resDir); err == nil {
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			ext := strings.ToLower(filepath.Ext(e.Name()))
			if ext == ".yml" || ext == ".yaml" {
				files = append(files, filepath.Join(resDir, e.Name()))
			}
		}
	}
	bundleFile := filepath.Join(root, BundleFileName)
	if _, err := os.Stat(bundleFile); err == nil {
		files = append(files, bundleFile)
	}

	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		rel, _ := filepath.Rel(root, f)
		relSlash := filepath.ToSlash(rel)

		var doc struct {
			Resources struct {
				Jobs      map[string]map[string]any `yaml:"jobs"`
				Pipelines map[string]map[string]any `yaml:"pipelines"`
			} `yaml:"resources"`
		}
		if err := yaml.Unmarshal(b, &doc); err != nil {
			continue
		}
		for key, jMap := range doc.Resources.Jobs {
			inv.Jobs = append(inv.Jobs, parseJob(key, relSlash, jMap, string(b)))
		}
		for key, pMap := range doc.Resources.Pipelines {
			inv.Pipelines = append(inv.Pipelines, parsePipeline(key, relSlash, pMap, string(b)))
		}
	}

	sort.Slice(inv.Jobs, func(i, j int) bool { return inv.Jobs[i].Key < inv.Jobs[j].Key })
	sort.Slice(inv.Pipelines, func(i, j int) bool { return inv.Pipelines[i].Key < inv.Pipelines[j].Key })
	return inv, nil
}

func parseJob(key, relPath string, m map[string]any, raw string) JobResource {
	j := JobResource{
		Key:         key,
		FilePath:    relPath,
		Name:        strVal(m["name"]),
		Description: strVal(m["description"]),
		Tasks:       []JobTask{},
		Parameters:  map[string]string{},
		Tags:        map[string]string{},
		RawYAML:     raw,
	}
	if v, ok := m["max_concurrent_runs"].(int); ok {
		j.MaxConcurrentRuns = v
	}
	if sched, ok := m["schedule"].(map[string]any); ok {
		j.ScheduleCron = strVal(sched["quartz_cron_expression"])
		j.ScheduleTimezone = strVal(sched["timezone_id"])
		j.PauseStatus = strVal(sched["pause_status"])
	}
	if tags, ok := m["tags"].(map[string]any); ok {
		for k, v := range tags {
			j.Tags[k] = stringifyScalar(v)
		}
	}
	if params, ok := m["parameters"].([]any); ok {
		for _, item := range params {
			if pm, ok := item.(map[string]any); ok {
				name := strVal(pm["name"])
				if name != "" {
					j.Parameters[name] = strVal(pm["default"])
				}
			}
		}
	}
	if tasks, ok := m["tasks"].([]any); ok {
		for _, item := range tasks {
			tm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			task := JobTask{
				TaskKey:           strVal(tm["task_key"]),
				Description:       strVal(tm["description"]),
				ExistingClusterID: strVal(tm["existing_cluster_id"]),
				EnvironmentKey:    strVal(tm["environment_key"]),
				DependsOn:         []string{},
				Parameters:        map[string]string{},
			}
			if deps, ok := tm["depends_on"].([]any); ok {
				for _, d := range deps {
					if dm, ok := d.(map[string]any); ok {
						if tk := strVal(dm["task_key"]); tk != "" {
							task.DependsOn = append(task.DependsOn, tk)
						}
					}
				}
			}
			switch {
			case tm["notebook_task"] != nil:
				task.Kind = "notebook"
				if nt, ok := tm["notebook_task"].(map[string]any); ok {
					task.Path = strVal(nt["notebook_path"])
					if bp, ok := nt["base_parameters"].(map[string]any); ok {
						for k, v := range bp {
							task.Parameters[k] = stringifyScalar(v)
						}
					}
				}
			case tm["sql_task"] != nil:
				task.Kind = "sql"
				if st, ok := tm["sql_task"].(map[string]any); ok {
					task.WarehouseID = strVal(st["warehouse_id"])
					if f, ok := st["file"].(map[string]any); ok {
						task.Path = strVal(f["path"])
					}
					if params, ok := st["parameters"].(map[string]any); ok {
						for k, v := range params {
							task.Parameters[k] = stringifyScalar(v)
						}
					}
				}
			case tm["spark_python_task"] != nil:
				task.Kind = "python"
				if pt, ok := tm["spark_python_task"].(map[string]any); ok {
					task.Path = strVal(pt["python_file"])
				}
			case tm["pipeline_task"] != nil:
				task.Kind = "pipeline"
				if pt, ok := tm["pipeline_task"].(map[string]any); ok {
					task.PipelineKey = strVal(pt["pipeline_id"])
				}
			default:
				task.Kind = "notebook"
			}
			j.Tasks = append(j.Tasks, task)
		}
	}
	return j
}

func parsePipeline(key, relPath string, m map[string]any, raw string) PipelineResource {
	p := PipelineResource{
		Key:           key,
		FilePath:      relPath,
		Name:          strVal(m["name"]),
		Catalog:       strVal(m["catalog"]),
		Schema:        strVal(m["schema"]),
		Target:        strVal(m["target"]),
		Serverless:    boolVal(m["serverless"]),
		Continuous:    boolVal(m["continuous"]),
		Development:   boolVal(m["development"]),
		Channel:       strVal(m["channel"]),
		Edition:       strVal(m["edition"]),
		Photon:        boolVal(m["photon"]),
		Libraries:     []PipelineLibrary{},
		Configuration: map[string]string{},
		RawYAML:       raw,
	}
	if p.Schema == "" && p.Target != "" {
		p.Schema = p.Target
	}
	if cfg, ok := m["configuration"].(map[string]any); ok {
		for k, v := range cfg {
			p.Configuration[k] = stringifyScalar(v)
		}
	}
	if libs, ok := m["libraries"].([]any); ok {
		for _, item := range libs {
			lm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if nb, ok := lm["notebook"].(map[string]any); ok {
				p.Libraries = append(p.Libraries, PipelineLibrary{Kind: "notebook", Path: strVal(nb["path"])})
			} else if f, ok := lm["file"].(map[string]any); ok {
				p.Libraries = append(p.Libraries, PipelineLibrary{Kind: "file", Path: strVal(f["path"])})
			} else if g, ok := lm["glob"].(map[string]any); ok {
				p.Libraries = append(p.Libraries, PipelineLibrary{Kind: "glob", Path: strVal(g["include"])})
			}
		}
	}
	return p
}

// SaveJob writes a Lakeflow Job resource into standard DABs YAML under resources/.
func SaveJob(root string, job JobResource) error {
	key := Slug(job.Key)
	if key == "" {
		return errors.New("job key is required")
	}
	rel := strings.TrimSpace(job.FilePath)
	if rel == "" {
		rel = "resources/" + key + ".job.yml"
	}
	abs, err := SafeJoin(root, rel)
	if err != nil {
		return err
	}

	// Preserve sibling jobs if the file already has multiple definitions.
	doc := map[string]any{}
	if b, err := os.ReadFile(abs); err == nil {
		_ = yaml.Unmarshal(b, &doc)
	}
	resMap, _ := doc["resources"].(map[string]any)
	if resMap == nil {
		resMap = map[string]any{}
	}
	jobsMap, _ := resMap["jobs"].(map[string]any)
	if jobsMap == nil {
		jobsMap = map[string]any{}
	}

	jBody := map[string]any{
		"name": job.Name,
	}
	if job.Name == "" {
		jBody["name"] = "[${bundle.target}] " + key
	}
	if job.Description != "" {
		jBody["description"] = job.Description
	}
	if job.MaxConcurrentRuns > 0 {
		jBody["max_concurrent_runs"] = job.MaxConcurrentRuns
	}
	if strings.TrimSpace(job.ScheduleCron) != "" {
		tz := job.ScheduleTimezone
		if tz == "" {
			tz = "UTC"
		}
		pause := job.PauseStatus
		if pause == "" {
			pause = "PAUSED"
		}
		jBody["schedule"] = map[string]any{
			"quartz_cron_expression": strings.TrimSpace(job.ScheduleCron),
			"timezone_id":            tz,
			"pause_status":           pause,
		}
	}
	if len(job.Tags) > 0 {
		jBody["tags"] = job.Tags
	}
	if len(job.Parameters) > 0 {
		var pList []map[string]any
		keys := make([]string, 0, len(job.Parameters))
		for k := range job.Parameters {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			pList = append(pList, map[string]any{"name": k, "default": job.Parameters[k]})
		}
		jBody["parameters"] = pList
	}

	needsDefaultEnv := false
	var taskList []map[string]any
	for _, t := range job.Tasks {
		tk := Slug(t.TaskKey)
		if tk == "" {
			continue
		}
		tm := map[string]any{
			"task_key": tk,
		}
		if t.Description != "" {
			tm["description"] = t.Description
		}
		if len(t.DependsOn) > 0 {
			var deps []map[string]any
			for _, dep := range t.DependsOn {
				if strings.TrimSpace(dep) != "" {
					deps = append(deps, map[string]any{"task_key": strings.TrimSpace(dep)})
				}
			}
			if len(deps) > 0 {
				tm["depends_on"] = deps
			}
		}
		if t.ExistingClusterID != "" {
			tm["existing_cluster_id"] = t.ExistingClusterID
		} else if t.EnvironmentKey != "" && (t.Kind == "notebook" || t.Kind == "python") {
			tm["environment_key"] = t.EnvironmentKey
			if t.EnvironmentKey == "default" {
				needsDefaultEnv = true
			}
		}

		switch t.Kind {
		case "sql":
			st := map[string]any{
				"file": map[string]any{"path": t.Path},
			}
			if t.WarehouseID != "" {
				st["warehouse_id"] = t.WarehouseID
			} else {
				st["warehouse_id"] = "${var.warehouse_id}"
			}
			if len(t.Parameters) > 0 {
				st["parameters"] = t.Parameters
			}
			tm["sql_task"] = st
		case "python":
			tm["spark_python_task"] = map[string]any{
				"python_file": t.Path,
			}
		case "pipeline":
			pid := t.PipelineKey
			if pid != "" && !strings.Contains(pid, "${") {
				pid = fmt.Sprintf("${resources.pipelines.%s.id}", pid)
			}
			tm["pipeline_task"] = map[string]any{
				"pipeline_id": pid,
			}
		default:
			nt := map[string]any{
				"notebook_path": t.Path,
			}
			if len(t.Parameters) > 0 {
				nt["base_parameters"] = t.Parameters
			}
			tm["notebook_task"] = nt
		}
		taskList = append(taskList, tm)
	}
	if len(taskList) > 0 {
		jBody["tasks"] = taskList
	}
	if needsDefaultEnv {
		jBody["environments"] = []map[string]any{
			{
				"environment_key": "default",
				"spec": map[string]any{
					"client": "2",
				},
			},
		}
	}

	jobsMap[key] = jBody
	resMap["jobs"] = jobsMap
	doc["resources"] = resMap

	out, err := marshalYAML(doc)
	if err != nil {
		return err
	}
	return writeFileAtomic(abs, out)
}

// SavePipelineResource writes a Lakeflow Declarative Pipeline definition into
// standard DABs YAML under resources/.
func SavePipelineResource(root string, pipe PipelineResource) error {
	key := Slug(pipe.Key)
	if key == "" {
		return errors.New("pipeline key is required")
	}
	rel := strings.TrimSpace(pipe.FilePath)
	if rel == "" {
		rel = "resources/" + key + ".pipeline.yml"
	}
	abs, err := SafeJoin(root, rel)
	if err != nil {
		return err
	}

	doc := map[string]any{}
	if b, err := os.ReadFile(abs); err == nil {
		_ = yaml.Unmarshal(b, &doc)
	}
	resMap, _ := doc["resources"].(map[string]any)
	if resMap == nil {
		resMap = map[string]any{}
	}
	pipesMap, _ := resMap["pipelines"].(map[string]any)
	if pipesMap == nil {
		pipesMap = map[string]any{}
	}

	pBody := map[string]any{
		"name": pipe.Name,
	}
	if pipe.Name == "" {
		pBody["name"] = "[${bundle.target}] " + key
	}
	if pipe.Catalog != "" {
		pBody["catalog"] = pipe.Catalog
	}
	schema := pipe.Schema
	if schema == "" {
		schema = pipe.Target
	}
	if schema != "" {
		pBody["schema"] = schema
	}
	if pipe.Serverless {
		pBody["serverless"] = true
	}
	if pipe.Continuous {
		pBody["continuous"] = true
	}
	if pipe.Development {
		pBody["development"] = true
	}
	if pipe.Channel != "" {
		pBody["channel"] = pipe.Channel
	}
	if pipe.Edition != "" {
		pBody["edition"] = pipe.Edition
	}
	if pipe.Photon && !pipe.Serverless {
		pBody["photon"] = true
	}
	if len(pipe.Configuration) > 0 {
		pBody["configuration"] = pipe.Configuration
	}
	var libs []map[string]any
	for _, l := range pipe.Libraries {
		if strings.TrimSpace(l.Path) == "" {
			continue
		}
		switch l.Kind {
		case "notebook":
			libs = append(libs, map[string]any{"notebook": map[string]any{"path": l.Path}})
		case "glob":
			libs = append(libs, map[string]any{"glob": map[string]any{"include": l.Path}})
		default:
			libs = append(libs, map[string]any{"file": map[string]any{"path": l.Path}})
		}
	}
	if len(libs) > 0 {
		pBody["libraries"] = libs
	}

	pipesMap[key] = pBody
	resMap["pipelines"] = pipesMap
	doc["resources"] = resMap

	out, err := marshalYAML(doc)
	if err != nil {
		return err
	}
	return writeFileAtomic(abs, out)
}

func strVal(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func boolVal(v any) bool {
	if b, ok := v.(bool); ok {
		return b
	}
	return false
}
