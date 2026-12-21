package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/databricks/databricks-sdk-go/apierr"
	"github.com/databricks/databricks-sdk-go/service/jobs"
	"github.com/databricks/databricks-sdk-go/service/pipelines"
	"github.com/databricks/databricks-sdk-go/service/workspace"
)

type JobScope struct {
	Profile     string `json:"profile"`
	User        string `json:"user"`
	WorkspaceID string `json:"workspaceId"`
}

type JobQuery struct {
	Kind  string `json:"kind"`
	JobID string `json:"jobId"`
	From  int64  `json:"from"`
	To    int64  `json:"to"`
	Token string `json:"token"`
}

type JobRow struct {
	ID       string `json:"id"`
	JobID    string `json:"jobId"`
	Name     string `json:"name"`
	Owner    string `json:"owner"`
	State    string `json:"state"`
	Active   bool   `json:"active"`
	Schedule string `json:"schedule"`
	Start    int64  `json:"start"`
	End      int64  `json:"end"`
	Attempt  int    `json:"attempt"`
}

type JobPage struct {
	Rows      []JobRow `json:"rows"`
	Next      string   `json:"next"`
	FetchedAt int64    `json:"fetchedAt"`
	Note      string   `json:"note"`
}

// Returning a typed projection prevents raw SDK configuration (including
// environment variables, task parameters and output data) reaching the webview.
type JobTask struct {
	Key        string   `json:"key"`
	ID         string   `json:"id"`
	State      string   `json:"state"`
	Error      string   `json:"error"`
	DependsOn  []string `json:"dependsOn"`
	Compute    string   `json:"compute"`
	Duration   int64    `json:"duration"`
	Attempt    int      `json:"attempt"`
	Repairable bool     `json:"repairable"`
}

type JobAttempt struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	State string `json:"state"`
	Start int64  `json:"start"`
	End   int64  `json:"end"`
}

type JobParameterView struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type JobDetail struct {
	Row        JobRow             `json:"row"`
	Tasks      []JobTask          `json:"tasks"`
	Attempts   []JobAttempt       `json:"attempts"`
	Parameters []JobParameterView `json:"parameters"`
	Original   string             `json:"original"`
	Message    string             `json:"message"`
	Partial    bool               `json:"partial"`
	CanRerun   bool               `json:"canRerun"`
	FetchedAt  int64              `json:"fetchedAt"`
}

type TaskEvidence struct {
	Error       string `json:"error"`
	Logs        string `json:"logs"`
	Truncated   bool   `json:"truncated"`
	OutputError string `json:"outputError"`
	LastSuccess int64  `json:"lastSuccess"`
	HistoryNote string `json:"historyNote"`
	Source      string `json:"source"`
	SourceNote  string `json:"sourceNote"`
	FetchedAt   int64  `json:"fetchedAt"`
}

type UpdateEvent struct {
	Level   string `json:"level"`
	Time    string `json:"time"`
	Step    string `json:"step"`
	Message string `json:"message"`
}

type UpdateEvidence struct {
	Events    []UpdateEvent `json:"events"`
	More      bool          `json:"more"`
	FetchedAt int64         `json:"fetchedAt"`
}

func jobReadError(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, apierr.ErrPermissionDenied):
		return errors.New("Access denied. Check your permissions for this resource in Databricks.")
	case errors.Is(err, context.DeadlineExceeded):
		return errors.New("The request timed out. Retry to refresh this section.")
	case errors.Is(err, context.Canceled):
		return errors.New("Request cancelled.")
	case isMissing(err):
		return errors.New("Resource unavailable. Check the workspace, identifier and access.")
	default:
		return errors.New(jobExcerpt(cleanErr(err), 400))
	}
}

var jobSensitiveLine = regexp.MustCompile("(?i)(token|password|passphrase|credential|passwd|secret|api[_ -]?key|authorization|bearer |dapi[a-z0-9]{10}|private[ _-]?key|signature=|sig=|://[^ /]*@|eyJ[a-zA-Z0-9_-]+\\.)")

func jobExcerpt(raw string, limit int) string {
	if len(raw) > limit {
		raw = raw[:limit]
	}
	lines := strings.Split(strings.ToValidUTF8(raw, ""), "\n")
	for i, line := range lines {
		if jobSensitiveLine.MatchString(line) {
			lines[i] = "[redacted]"
		}
	}
	return strings.Join(lines, "\n")
}

var safeParameter = regexp.MustCompile("(?i)^(?:date|start_date|end_date|run_date|year|month|day|limit|batch_size|dry_run)$")
var safeValue = regexp.MustCompile("^(?:[0-9]{1,8}|[0-9]{4}-[0-9]{2}-[0-9]{2}|true|false)$")

func parameterView(name, value string) JobParameterView {
	if !safeParameter.MatchString(name) || !safeValue.MatchString(value) {
		value = "[hidden]"
	}
	return JobParameterView{Name: name, Value: value}
}

func runState(st *jobs.RunState) string {
	if st == nil {
		return "UNKNOWN"
	}
	if st.ResultState != "" {
		return string(st.ResultState)
	}
	return string(st.LifeCycleState)
}

func activeJob(st *jobs.RunState) bool {
	if st == nil || st.ResultState != "" {
		return false
	}
	switch st.LifeCycleState {
	case "PENDING", "BLOCKED", "QUEUED", "RUNNING", "WAITING_FOR_RETRY":
		return true
	}
	return false
}

func runID(id string) (int64, error) {
	n, err := strconv.ParseInt(id, 10, 64)
	if err != nil || n <= 0 || fmt.Sprint(n) != id {
		return 0, errors.New("Invalid job or run ID.")
	}
	return n, nil
}

var pipelineID = regexp.MustCompile("^[a-zA-Z0-9_-]{1,100}$")

func jobSchedule(c *jobs.CronSchedule) string {
	if c == nil {
		return ""
	}
	return strings.TrimSpace(c.QuartzCronExpression + " " + c.TimezoneId + " " + string(c.PauseStatus))
}

func (s *WorkspaceService) jobClient(ctx context.Context, scope JobScope) (*apiClients, error) {
	if scope.Profile == "" || scope.User == "" {
		return nil, errors.New("Connect to this workspace and recheck access.")
	}
	return s.verifiedClient(ctx, scope.Profile, scope.User, scope.WorkspaceID, "jobs")
}

// The SDK's iterators hide continuation tokens. Use the same SDK request and
// response types directly for a single bounded page.
func jobPage(ctx context.Context, c *apiClients, endpoint string, req, res any) error {
	headers := map[string]string{"Accept": "application/json"}
	if id := c.api.Config.WorkspaceID; id != "" {
		headers["X-Databricks-Workspace-Id"] = id
	}
	return c.api.Do(ctx, http.MethodGet, endpoint, headers, nil, req, res)
}

func (s *WorkspaceService) JobActivity(ctx context.Context, scope JobScope, q JobQuery) (JobPage, error) {
	out := JobPage{Rows: []JobRow{}}
	ctx, cancel := context.WithTimeout(ctx, overviewTimeout)
	defer cancel()
	c, err := s.jobClient(ctx, scope)
	if err != nil {
		return out, err
	}
	if q.From < 0 || q.To < 0 || (q.To != 0 && q.To <= q.From) {
		return out, errors.New("Choose a valid time range.")
	}
	runs := jobs.ListRunsRequest{Limit: 25, StartTimeFrom: q.From}
	if q.To > 0 {
		runs.StartTimeTo = q.To - 1
	}
	switch q.Kind {
	case "runs":
		if q.JobID != "" {
			runs.JobId, err = runID(q.JobID)
			if err != nil {
				return out, err
			}
		}
		runs.PageToken = q.Token
		var page jobs.ListRunsResponse
		if err = jobPage(ctx, c, "/api/2.2/jobs/runs/list", runs, &page); err != nil {
			return out, jobReadError(err)
		}
		out.Next = page.NextPageToken
		for _, r := range page.Runs {
			out.Rows = append(out.Rows, JobRow{ID: fmt.Sprint(r.RunId), JobID: fmt.Sprint(r.JobId), Name: r.RunName, Owner: r.CreatorUserName, State: runState(r.State), Active: activeJob(r.State), Start: r.StartTime, End: r.EndTime, Attempt: r.AttemptNumber, Schedule: jobSchedule(r.Schedule)})
		}
	case "jobs":
		var (
			page      jobs.ListJobsResponse
			jobsErr   error
			recent    jobs.ListRunsResponse
			recentErr error
			wg        sync.WaitGroup
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			jobsErr = jobPage(ctx, c, "/api/2.2/jobs/list", jobs.ListJobsRequest{Limit: 25, PageToken: q.Token}, &page)
		}()
		go func() {
			defer wg.Done()
			recentErr = jobPage(ctx, c, "/api/2.2/jobs/runs/list", runs, &recent)
		}()
		wg.Wait()
		if jobsErr != nil {
			return out, jobReadError(jobsErr)
		}
		out.Next = page.NextPageToken
		if recentErr != nil {
			out.Note = "Recent activity unavailable. " + jobReadError(recentErr).Error()
		} else if recent.NextPageToken != "" {
			out.Note = "Activity covers the latest 25 workspace runs in this period. Open a job for its history."
		}
		for _, j := range page.Jobs {
			row := JobRow{ID: fmt.Sprint(j.JobId), JobID: fmt.Sprint(j.JobId), Owner: j.CreatorUserName}
			if j.Settings != nil {
				row.Schedule = jobSchedule(j.Settings.Schedule)
				row.Name = j.Settings.Name
			}
			for _, r := range recent.Runs {
				if r.JobId == j.JobId {
					row.Active = row.Active || activeJob(r.State)
					if row.State == "" || (row.End == 0 && r.EndTime != 0) {
						row.State = runState(r.State)
						row.Start = r.StartTime
						row.End = r.EndTime
						row.Attempt = r.AttemptNumber
					}
				}
			}
			out.Rows = append(out.Rows, row)
		}
	case "pipelines":
		var page pipelines.ListPipelinesResponse
		if err = jobPage(ctx, c, "/api/2.0/pipelines", pipelines.ListPipelinesRequest{MaxResults: 25, PageToken: q.Token}, &page); err != nil {
			return out, jobReadError(err)
		}
		out.Next = page.NextPageToken
		for _, p := range page.Statuses {
			row := JobRow{ID: p.PipelineId, Name: p.Name, Owner: p.CreatorUserName, State: string(p.State), Active: p.State == "RUNNING" || p.State == "STARTING"}
			if len(p.LatestUpdates) > 0 {
				u := p.LatestUpdates[0]
				row.State = string(u.State)
				if t, e := time.Parse(time.RFC3339, u.CreationTime); e == nil {
					row.Start = t.UnixMilli()
				}
			}
			out.Rows = append(out.Rows, row)
		}
	default:
		return out, errors.New("Choose Jobs, Runs or Pipelines.")
	}
	out.FetchedAt = time.Now().UnixMilli()
	return out, nil
}

func readJobRun(ctx context.Context, c *apiClients, id string) (*jobs.Run, error) {
	n, err := runID(id)
	if err != nil {
		return nil, err
	}
	r, err := c.jobs.GetRun(ctx, jobs.GetRunRequest{RunId: n, IncludeHistory: true})
	if err != nil {
		return nil, jobReadError(err)
	}
	if r.RunId != n {
		return nil, errors.New("Unexpected run ID. Refresh this workspace.")
	}
	return r, nil
}

func taskCompute(cluster, key string, newCluster bool, sqlTask *jobs.SqlTask, pipeline *jobs.PipelineTask) string {
	switch {
	case cluster != "":
		return "Cluster " + cluster
	case key != "":
		return "Job cluster " + key
	case newCluster:
		return "New cluster"
	case sqlTask != nil:
		return "Warehouse " + sqlTask.WarehouseId
	case pipeline != nil:
		return "Pipeline " + pipeline.PipelineId
	default:
		return "Job defaults / serverless"
	}
}

func jobProjection(r *jobs.Run) JobDetail {
	out := JobDetail{Row: JobRow{ID: fmt.Sprint(r.RunId), JobID: fmt.Sprint(r.JobId), Name: r.RunName, Owner: r.CreatorUserName, State: runState(r.State), Active: activeJob(r.State), Start: r.StartTime, End: r.EndTime, Attempt: r.AttemptNumber, Schedule: jobSchedule(r.Schedule)}, Partial: r.NextPageToken != "" || r.HasMore, FetchedAt: time.Now().UnixMilli()}
	if r.State != nil {
		out.Message = jobExcerpt(r.State.StateMessage, 1200)
	}
	if r.OriginalAttemptRunId > 0 && r.OriginalAttemptRunId != r.RunId {
		out.Original = fmt.Sprint(r.OriginalAttemptRunId)
	}
	for _, p := range r.JobParameters {
		out.Parameters = append(out.Parameters, parameterView(p.Name, p.Value))
	}
	if r.OverridingParameters != nil {
		out.Parameters = append(out.Parameters, JobParameterView{Name: "Task overrides", Value: "[hidden]"})
	}
	for _, a := range r.RepairHistory {
		out.Attempts = append(out.Attempts, JobAttempt{ID: fmt.Sprint(a.Id), Kind: string(a.Type), State: runState(a.State), Start: a.StartTime, End: a.EndTime})
	}
	out.CanRerun = r.JobId > 0 && r.RunType == "JOB_RUN" && r.EndTime > 0 && !out.Partial && r.State != nil && (r.State.LifeCycleState == "TERMINATED" || r.State.LifeCycleState == "INTERNAL_ERROR" || r.State.LifeCycleState == "SKIPPED")
	for _, t := range r.Tasks {
		task := JobTask{Key: t.TaskKey, ID: fmt.Sprint(t.RunId), State: runState(t.State), Attempt: t.AttemptNumber, Duration: t.RunDuration, Compute: taskCompute(t.ExistingClusterId, t.JobClusterKey, t.NewCluster != nil, t.SqlTask, t.PipelineTask)}
		if t.State != nil {
			task.Error = jobExcerpt(t.State.StateMessage, 1200)
			task.Repairable = out.CanRerun && isFailure(r.State) && (t.State.ResultState == "FAILED" || t.State.ResultState == "TIMEDOUT" || t.State.LifeCycleState == "INTERNAL_ERROR") && !t.Disabled
		}
		if task.Duration == 0 && t.EndTime > 0 && t.StartTime > 0 {
			task.Duration = t.EndTime - t.StartTime
		}
		for _, d := range t.DependsOn {
			task.DependsOn = append(task.DependsOn, d.TaskKey)
		}
		out.Tasks = append(out.Tasks, task)
	}
	return out
}

func (s *WorkspaceService) InspectJob(ctx context.Context, scope JobScope, id string, pipeline bool) (JobDetail, error) {
	ctx, cancel := context.WithTimeout(ctx, overviewTimeout)
	defer cancel()
	c, err := s.jobClient(ctx, scope)
	if err != nil {
		return JobDetail{}, err
	}
	if !pipeline {
		r, err := readJobRun(ctx, c, id)
		if err != nil {
			return JobDetail{}, err
		}
		return jobProjection(r), nil
	}
	if !pipelineID.MatchString(id) {
		return JobDetail{}, errors.New("Invalid pipeline ID.")
	}
	var (
		p       *pipelines.GetPipelineResponse
		pErr    error
		history pipelines.ListUpdatesResponse
		hErr    error
		wg      sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		p, pErr = c.pipelines.GetByPipelineId(ctx, id)
	}()
	go func() {
		defer wg.Done()
		hErr = jobPage(ctx, c, "/api/2.0/pipelines/"+id+"/updates", pipelines.ListUpdatesRequest{MaxResults: 25}, &history)
	}()
	wg.Wait()
	if pErr != nil {
		return JobDetail{}, jobReadError(pErr)
	}
	out := JobDetail{Row: JobRow{ID: id, Name: p.Name, Owner: p.CreatorUserName, State: string(p.State), Active: p.State == "RUNNING" || p.State == "STARTING"}, FetchedAt: time.Now().UnixMilli()}
	if hErr != nil {
		out.Message = "Update history unavailable. " + jobReadError(hErr).Error()
		for _, u := range p.LatestUpdates {
			at, _ := time.Parse(time.RFC3339, u.CreationTime)
			out.Attempts = append(out.Attempts, JobAttempt{ID: u.UpdateId, State: string(u.State), Start: at.UnixMilli()})
		}
		out.Partial = true
	} else {
		out.Partial = history.NextPageToken != ""
		for _, u := range history.Updates {
			out.Attempts = append(out.Attempts, JobAttempt{ID: u.UpdateId, State: string(u.State), Start: u.CreationTime})
		}
	}
	return out, nil
}

func (s *WorkspaceService) PipelineEvents(ctx context.Context, scope JobScope, id, update string) (UpdateEvidence, error) {
	ctx, cancel := context.WithTimeout(ctx, overviewTimeout)
	defer cancel()
	var out UpdateEvidence
	if !pipelineID.MatchString(id) || !pipelineID.MatchString(update) {
		return out, errors.New("Invalid pipeline or update ID.")
	}
	c, err := s.jobClient(ctx, scope)
	if err != nil {
		return out, err
	}
	var res pipelines.ListPipelineEventsResponse
	req := pipelines.ListPipelineEventsRequest{Filter: "origin.update_id = '" + update + "'", MaxResults: 50}
	if err = jobPage(ctx, c, "/api/2.0/pipelines/"+id+"/events", req, &res); err != nil {
		return out, jobReadError(err)
	}
	for _, e := range res.Events {
		if e.Origin == nil || e.Origin.UpdateId != update {
			continue
		}
		out.Events = append(out.Events, UpdateEvent{Level: string(e.Level), Time: e.Timestamp, Step: e.Origin.FlowName, Message: jobExcerpt(e.Message, 1000)})
	}
	out.More = res.NextPageToken != ""
	out.FetchedAt = time.Now().UnixMilli()
	return out, nil
}

func taskSource(t jobs.RunTask) string {
	var p string
	switch {
	case t.NotebookTask != nil && t.NotebookTask.Source != "GIT":
		p = t.NotebookTask.NotebookPath
	case t.SparkPythonTask != nil && t.SparkPythonTask.Source != "GIT":
		p = t.SparkPythonTask.PythonFile
	}
	if !strings.HasPrefix(p, "/") || path.Clean(p) != p || strings.Contains(p, "{{") {
		return ""
	}
	return "/" + strings.TrimPrefix(strings.TrimPrefix(p, "/Workspace/"), "/")
}

func (s *WorkspaceService) InspectJobTask(ctx context.Context, scope JobScope, id, taskID string) (TaskEvidence, error) {
	ctx, cancel := context.WithTimeout(ctx, overviewTimeout)
	defer cancel()
	out := TaskEvidence{SourceNote: "No verified workspace source. Open the run in Databricks.", HistoryNote: "No successful task in the previous 25 completed runs."}
	c, err := s.jobClient(ctx, scope)
	if err != nil {
		return out, err
	}
	r, err := readJobRun(ctx, c, id)
	if err != nil {
		return out, err
	}
	var task *jobs.RunTask
	for i := range r.Tasks {
		if r.Tasks[i].RunId > 0 && fmt.Sprint(r.Tasks[i].RunId) == taskID {
			task = &r.Tasks[i]
			break
		}
	}
	if task == nil {
		return out, errors.New("This task attempt is unavailable. Refresh the run.")
	}
	var (
		srcPath    = taskSource(*task)
		st         *workspace.ObjectInfo
		stErr      error
		runOut     *jobs.RunOutput
		outErr     error
		history    jobs.ListRunsResponse
		historyErr error
		hasHistory = r.JobId > 0 && r.StartTime > 0
		wg         sync.WaitGroup
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		runOut, outErr = c.jobs.GetRunOutputByRunId(ctx, task.RunId)
	}()
	if srcPath != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st, stErr = c.workspace.GetStatus(ctx, workspace.GetStatusRequest{Path: srcPath})
		}()
	}
	if hasHistory {
		wg.Add(1)
		go func() {
			defer wg.Done()
			historyErr = jobPage(ctx, c, "/api/2.2/jobs/runs/list", jobs.ListRunsRequest{JobId: r.JobId, CompletedOnly: true, StartTimeTo: r.StartTime - 1, ExpandTasks: true, Limit: 25}, &history)
		}()
	}
	wg.Wait()

	if srcPath != "" && stErr == nil && st != nil && st.Path == srcPath && ((st.ObjectType == workspace.ObjectTypeNotebook && st.Language == workspace.LanguagePython) || (st.ObjectType == workspace.ObjectTypeFile && strings.HasSuffix(srcPath, ".py"))) {
		out.Source = srcPath
		out.SourceNote = "Verified workspace path. The local copy or current revision may differ from this attempt."
	}
	if outErr != nil {
		out.OutputError = jobReadError(outErr).Error()
	} else if runOut != nil {
		out.Error = jobExcerpt(runOut.Error, 2000)
		excerpt := strings.TrimSpace(runOut.ErrorTrace + "\n" + runOut.Logs)
		out.Logs = jobExcerpt(excerpt, 8192)
		out.Truncated = runOut.LogsTruncated || len(excerpt) > 8192
	}
	if hasHistory {
		if historyErr != nil {
			out.HistoryNote = jobReadError(historyErr).Error()
		} else {
			for _, run := range history.Runs {
				for _, t := range run.Tasks {
					if t.TaskKey == task.TaskKey && runState(t.State) == "SUCCESS" {
						out.LastSuccess = t.RunDuration
						if out.LastSuccess == 0 && t.StartTime > 0 && t.EndTime > 0 {
							out.LastSuccess = t.EndTime - t.StartTime
						}
						out.HistoryNote = ""
						break
					}
				}
				if out.HistoryNote == "" {
					break
				}
			}
		}
	} else {
		out.HistoryNote = "No job history available."
	}
	out.FetchedAt = time.Now().UnixMilli()
	return out, nil
}
