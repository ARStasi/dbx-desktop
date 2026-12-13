package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"dbx-desktop/internal/settings"
	"github.com/databricks/databricks-sdk-go/service/jobs"
	"github.com/databricks/databricks-sdk-go/service/pipelines"
)

type RecoveryRequest struct {
	Scope  JobScope `json:"scope"`
	Action string   `json:"action"`
	ID     string   `json:"id"`
	Task   string   `json:"task"`
}

type RecoveryPreview struct {
	Ticket     string             `json:"ticket"`
	Name       string             `json:"name"`
	Target     string             `json:"target"`
	Compute    []string           `json:"compute"`
	Tasks      []string           `json:"tasks"`
	Parameters []JobParameterView `json:"parameters"`
	Strict     bool               `json:"strict"`
}

type RecoveryOutcome struct {
	RunID    string `json:"runId"`
	UpdateID string `json:"updateId"`
	RepairID string `json:"repairId"`
	Unknown  bool   `json:"unknown"`
}

type pendingRecovery struct {
	request RecoveryRequest
	digest  [32]byte
	expires time.Time
}

type recoveryPlan struct {
	Preview  RecoveryPreview
	Endpoint string
	Payload  any
	Version  [32]byte
}

func recoveryHash(v any) [32]byte {
	data, _ := json.Marshal(v)
	return sha256.Sum256(data)
}

func recoveryPolicy(m settings.WorkspaceMeta, scope JobScope) error {
	if m.Security.ReadOnly || m.Security.Level == "read-only" || slices.Contains(m.Visibility.HiddenViews, "jobs") {
		return errors.New("Job recovery is disabled for this workspace.")
	}
	if scope.WorkspaceID == "" || scope.User == "" || scope.Profile == "" {
		return errors.New("Verify the workspace ID and identity before recovery.")
	}
	return nil
}

func affectedTasks(tasks []JobTask, root string) ([]string, error) {
	affected := map[string]bool{}
	for _, t := range tasks {
		if t.Key == root && t.Repairable {
			affected[root] = true
		}
	}
	if len(affected) == 0 {
		return nil, errors.New("This task is no longer eligible for repair.")
	}
	for changed := true; changed; {
		changed = false
		for _, t := range tasks {
			if affected[t.Key] {
				continue
			}
			for _, parent := range t.DependsOn {
				if affected[parent] {
					affected[t.Key] = true
					changed = true
					break
				}
			}
		}
	}
	var names []string
	for _, t := range tasks {
		if affected[t.Key] {
			names = append(names, t.Key)
		}
	}
	return names, nil
}

func (s *WorkspaceService) planRecovery(ctx context.Context, req RecoveryRequest) (*apiClients, recoveryPlan, error) {
	var plan recoveryPlan
	m, err := s.store.Meta(req.Scope.Profile)
	if err != nil {
		return nil, plan, err
	}
	if err = recoveryPolicy(m, req.Scope); err != nil {
		return nil, plan, err
	}
	c, err := s.jobClient(ctx, req.Scope)
	if err != nil {
		return nil, plan, err
	}
	p := &plan.Preview
	p.Target = req.Scope.Profile + " · " + req.Scope.WorkspaceID + " · " + req.Scope.User
	p.Strict = m.Prod || m.Security.Level == "strict" || m.Security.ConfirmDestructive == "type-name"
	if req.Action == "update" {
		if !pipelineID.MatchString(req.ID) {
			return nil, plan, errors.New("Invalid pipeline ID.")
		}
		pipe, e := pipelines.NewPipelines(c.api).GetByPipelineId(ctx, req.ID)
		if e != nil {
			return nil, plan, jobReadError(e)
		}
		if pipe.PipelineId != req.ID || pipe.State != "IDLE" {
			return nil, plan, errors.New("Only idle pipelines can be updated here.")
		}
		p.Name = pipe.Name
		p.Tasks = []string{"All pipeline flows"}
		p.Compute = []string{"Configured pipeline compute"}
		if pipe.Spec != nil && pipe.Spec.Serverless {
			p.Compute = []string{"Serverless pipeline compute"}
		}
		plan.Endpoint = "/api/2.0/pipelines/" + req.ID + "/updates"
		plan.Payload = struct{}{}
		plan.Version = recoveryHash([]any{pipe.Spec, pipe.LatestUpdates, pipe.LastModified})
		return c, plan, nil
	}
	r, err := readJobRun(ctx, c, req.ID)
	if err != nil {
		return nil, plan, err
	}
	d := jobProjection(r)
	p.Name = r.RunName
	if req.Action == "cancel" {
		if !d.Row.Active || r.EndTime != 0 {
			return nil, plan, errors.New("This run is no longer active. Refresh to see its outcome.")
		}
		p.Tasks = []string{"All active tasks in run " + req.ID}
		p.Compute = []string{"Existing run compute"}
		plan.Endpoint = "/api/2.2/jobs/runs/cancel"
		plan.Payload = jobs.CancelRun{RunId: r.RunId}
		return c, plan, nil
	}
	if !d.CanRerun {
		return nil, plan, errors.New("This attempt is not eligible for recovery. Check the run in Databricks.")
	}
	current, err := c.jobs.Get(ctx, jobs.GetJobRequest{JobId: r.JobId})
	if err != nil {
		return nil, plan, jobReadError(err)
	}
	if current.JobId != r.JobId || current.Settings == nil || current.HasMore || current.NextPageToken != "" || len(current.Settings.Tasks) == 0 {
		return nil, plan, errors.New("Could not verify the entire job definition. Open in Databricks.")
	}
	plan.Version = recoveryHash([]any{current.Settings, r.JobParameters, r.RepairHistory, r.EndTime})
	p.Name = current.Settings.Name + " · job " + fmt.Sprint(r.JobId)
	switch req.Action {
	case "rerun":
		plan.Endpoint = "/api/2.2/jobs/run-now"
		plan.Payload = jobs.RunNow{JobId: r.JobId}
		for _, v := range current.Settings.Parameters {
			p.Parameters = append(p.Parameters, parameterView(v.Name, v.Default))
		}
		for _, t := range current.Settings.Tasks {
			p.Tasks = append(p.Tasks, t.TaskKey)
		}
	case "repair":
		p.Tasks, err = affectedTasks(d.Tasks, req.Task)
		if err != nil {
			return nil, plan, err
		}
		p.Parameters = d.Parameters
		// A changed DAG invalidates the downstream impact of a repair.
		if !sameTaskGraph(d.Tasks, current.Settings.Tasks) {
			return nil, plan, errors.New("Job dependencies changed. Review this repair in Databricks.")
		}
		repair := jobs.RepairRun{RunId: r.RunId, RerunTasks: []string{req.Task}, RerunDependentTasks: true}
		for _, a := range r.RepairHistory {
			if a.Type == "REPAIR" {
				repair.LatestRepairId = a.Id
			}
		}
		plan.Endpoint = "/api/2.2/jobs/runs/repair"
		plan.Payload = repair
	default:
		return nil, plan, errors.New("Unsupported recovery action.")
	}
	for _, t := range current.Settings.Tasks {
		if slices.Contains(p.Tasks, t.TaskKey) {
			compute := taskCompute(t.ExistingClusterId, t.JobClusterKey, t.NewCluster != nil, t.SqlTask, t.PipelineTask)
			if !slices.Contains(p.Compute, compute) {
				p.Compute = append(p.Compute, compute)
			}
		}
	}
	return c, plan, nil
}

func sameTaskGraph(previous []JobTask, current []jobs.Task) bool {
	if len(previous) != len(current) {
		return false
	}
	for _, t := range current {
		idx := slices.IndexFunc(previous, func(p JobTask) bool { return p.Key == t.TaskKey })
		if idx < 0 || len(previous[idx].DependsOn) != len(t.DependsOn) {
			return false
		}
		for _, dep := range t.DependsOn {
			if !slices.Contains(previous[idx].DependsOn, dep.TaskKey) {
				return false
			}
		}
	}
	return true
}

func (s *WorkspaceService) PreviewRecovery(ctx context.Context, req RecoveryRequest) (RecoveryPreview, error) {
	ctx, cancel := context.WithTimeout(ctx, overviewTimeout)
	defer cancel()
	_, plan, err := s.planRecovery(ctx, req)
	if err != nil {
		return RecoveryPreview{}, err
	}
	ticket := rand.Text()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.recoveries == nil {
		s.recoveries = make(map[string]pendingRecovery)
	}
	for k, v := range s.recoveries {
		if time.Now().After(v.expires) {
			delete(s.recoveries, k)
		}
	}
	if len(s.recoveries) >= 64 {
		return RecoveryPreview{}, errors.New("Too many pending previews. Wait for an earlier preview to expire.")
	}
	s.recoveries[ticket] = pendingRecovery{req, recoveryHash(plan), time.Now().Add(2 * time.Minute)}
	plan.Preview.Ticket = ticket
	return plan.Preview, nil
}

func (s *WorkspaceService) SubmitRecovery(ctx context.Context, ticket string, confirmed bool, typedProfile string) (RecoveryOutcome, error) {
	var out RecoveryOutcome
	s.mu.Lock()
	pending, ok := s.recoveries[ticket]
	delete(s.recoveries, ticket)
	s.mu.Unlock()
	if !ok || !confirmed || time.Now().After(pending.expires) {
		return out, errors.New("Review and confirm a fresh recovery preview.")
	}
	ctx, cancel := context.WithTimeout(ctx, overviewTimeout)
	defer cancel()
	req := pending.request
	c, plan, err := s.planRecovery(ctx, req)
	if err != nil {
		return out, err
	}
	if plan.Preview.Strict && typedProfile != req.Scope.Profile {
		return out, errors.New("The profile confirmation did not match.")
	}
	if recoveryHash(plan) != pending.digest {
		return out, errors.New("The run, job or workspace changed. Review a new preview.")
	}
	if s.pool.connected(req.Scope.Profile, req.Scope.User) != c {
		return out, errors.New("Connection changed. Reconnect before recovery.")
	}
	return postRecovery(ctx, c, plan, req)
}

// SDK reads use its standard backoff. Mutations deliberately use a single
// authenticated POST without the SDK's retry loop or redirects. Never include
// a response body or the original request in an error returned to the UI.
func postRecovery(ctx context.Context, c *apiClients, plan recoveryPlan, req RecoveryRequest) (RecoveryOutcome, error) {
	var out RecoveryOutcome
	body, err := json.Marshal(plan.Payload)
	if err != nil {
		return out, errors.New("Cannot prepare recovery request.")
	}
	cfg := c.api.Config
	r, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(cfg.Host, "/")+plan.Endpoint, bytes.NewReader(body))
	if err != nil {
		return out, errors.New("Invalid workspace URL.")
	}
	if cfg.WorkspaceID != "" {
		r.Header.Set("X-Databricks-Workspace-Id", cfg.WorkspaceID)
	}
	r.Header.Set("Content-Type", "application/json")
	if err = cfg.Authenticate(r); err != nil {
		return out, errors.New("Could not authenticate the recovery request.")
	}
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(r)
	unknown := RecoveryOutcome{Unknown: true}
	if err != nil {
		return unknown, nil
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusForbidden || res.StatusCode == http.StatusUnauthorized {
		return out, errors.New("Databricks denied recovery. Recheck sign-in and permissions.")
	}
	if res.StatusCode >= 400 && res.StatusCode < 500 && res.StatusCode != 408 {
		return out, fmt.Errorf("Recovery rejected by Databricks (HTTP %d). Refresh eligibility and review the remote run.", res.StatusCode)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return unknown, nil
	}
	if req.Action == "cancel" {
		out.RunID = req.ID
		return out, nil
	}
	var result struct {
		RunID    int64  `json:"run_id"`
		RepairID int64  `json:"repair_id"`
		UpdateID string `json:"update_id"`
	}
	if err = json.NewDecoder(io.LimitReader(res.Body, 1<<16)).Decode(&result); err != nil {
		return unknown, nil
	}
	switch {
	case req.Action == "rerun" && result.RunID > 0:
		out.RunID = fmt.Sprint(result.RunID)
	case req.Action == "repair" && result.RepairID > 0:
		out.RunID = req.ID
		out.RepairID = fmt.Sprint(result.RepairID)
	case req.Action == "update" && pipelineID.MatchString(result.UpdateID):
		out.UpdateID = result.UpdateID
	default:
		return unknown, nil
	}
	return out, nil
}
