package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"dbx-desktop/internal/settings"
	"github.com/databricks/databricks-sdk-go/service/jobs"
)

type jobFixture struct {
	scope            JobScope
	service          *WorkspaceService
	posts            atomic.Int32
	status           atomic.Int32
	running          atomic.Bool
	stoppedWarehouse atomic.Bool
}

func newJobFixture(t *testing.T) *jobFixture {
	t.Helper()
	fixture := &jobFixture{scope: JobScope{"dev", "reader", "11"}}
	fixture.status.Store(200)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == "POST" {
			fixture.posts.Add(1)
			w.WriteHeader(int(fixture.status.Load()))
		}
		switch r.URL.Path {
		case "/.well-known/databricks-config":
			fmt.Fprint(w, `{}`)
		case "/api/2.0/preview/scim/v2/Me":
			fmt.Fprint(w, `{"userName":"reader"}`)
		case "/api/2.1/unity-catalog/current-metastore-assignment":
			fmt.Fprint(w, `{"workspace_id":11}`)
		case "/api/2.2/jobs/runs/get":
			if fixture.running.Load() {
				fmt.Fprint(w, `{"job_id":7,"run_id":123,"state":{"life_cycle_state":"RUNNING"}}`)
				return
			}
			fmt.Fprint(w, `{"job_id":7,"run_id":123,"run_name":"nightly","run_type":"JOB_RUN","start_time":1300,"end_time":3400,
    "job_parameters":[{"name":"password","value":"secret-value"},{"name":"year","value":"2026"}],
    "state":{"result_state":"FAILED","life_cycle_state":"TERMINATED"},
    "tasks":[{"task_key":"extract","run_id":1,"state":{"result_state":"SUCCESS"}},
     {"task_key":"load","run_id":2,"depends_on":[{"task_key":"extract"}],"state":{"result_state":"FAILED","state_message":"failure\npassword=secret-value"}},
     {"task_key":"report","run_id":3,"depends_on":[{"task_key":"load"}],"state":{"life_cycle_state":"SKIPPED"}}]}`)
		case "/api/2.2/jobs/get":
			fmt.Fprint(w, `{"job_id":7,"settings":{"name":"nightly","tasks":[{"task_key":"extract"},{"task_key":"load","depends_on":[{"task_key":"extract"}]},{"task_key":"report","depends_on":[{"task_key":"load"}]}]}}`)
		case "/api/2.2/jobs/runs/get-output":
			w.WriteHeader(403)
			fmt.Fprint(w, `{"error_code":"PERMISSION_DENIED","message":"log denied"}`)
		case "/api/2.2/jobs/runs/list":
			fmt.Fprint(w, `{"runs":[{"run_id":6,"tasks":[{"task_key":"load","run_duration":340,"state":{"result_state":"SUCCESS"}}]}],"next_page_token":"next"}`)
		case "/api/2.1/unity-catalog/schemas":
			if r.Method != "POST" {
				t.Error("expected a create request")
			}
			fmt.Fprint(w, `{"error_code":"TEMPORARILY_UNAVAILABLE"}`)
		case "/api/2.0/sql/warehouses/fixture":
			if fixture.stoppedWarehouse.Load() {
				fmt.Fprint(w, `{"id":"fixture","state":"STOPPED"}`)
			} else {
				fmt.Fprint(w, `{"id":"fixture","state":"RUNNING"}`)
			}
		case "/api/2.0/sql/statements":
			fmt.Fprint(w, `{"statement_id":"1","status":{"state":"SUCCEEDED"},"result":{"data_array":[["1"]]}}`)
		case "/api/2.2/jobs/runs/repair":
			var v jobs.RepairRun
			if err := json.NewDecoder(r.Body).Decode(&v); err != nil || !slices.Equal(v.RerunTasks, []string{"load"}) || v.RunId != 123 || !v.RerunDependentTasks {
				t.Errorf("bad repair payload %+v (%v)", v, err)
			}
			fmt.Fprint(w, `{"repair_id":9007199254740993}`)
		case "/api/2.0/pipelines/abc":
			fmt.Fprint(w, `{"pipeline_id":"abc","state":"IDLE"}`)
		case "/api/2.0/pipelines/abc/updates":
			fmt.Fprint(w, `{"updates":[{"update_id":"xyz","state":"FAILED"}]}`)
		case "/api/2.0/pipelines/abc/events":
			fmt.Fprint(w, `{"events":[{"level":"ERROR","origin":{"update_id":"xyz","flow_name":"report"}},{"origin":{"update_id":"other"}}]}`)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(server.Close)
	dir := t.TempDir()
	cfg := filepath.Join(dir, "cfg")
	if err := os.WriteFile(cfg, []byte("[dev]\nhost = "+server.URL+"\ntoken = fixture\n"), 0600); err != nil {
		t.Fatal(err)
	}
	s := &WorkspaceService{cfgPath: cfg, store: settings.New(filepath.Join(dir, "settings")), pool: newClientPool(cfg, func() string { return "" })}
	info, err := s.Connect("dev")
	if err != nil || info.Status != "connected" {
		t.Fatalf("connect %+v %v", info, err)
	}
	fixture.service = s
	return fixture
}

func TestJobFailedTaskWithoutLog(t *testing.T) {
	f := newJobFixture(t)
	ctx := context.Background()
	d, err := f.service.InspectJob(ctx, f.scope, "123", false)
	if err != nil || len(d.Tasks) != 3 || !d.Tasks[1].Repairable || d.Tasks[2].State != "SKIPPED" {
		t.Fatalf("detail %+v %v", d, err)
	}
	b, _ := json.Marshal(d)
	if strings.Contains(string(b), "secret-value") || d.Parameters[1].Value != "2026" {
		t.Fatalf("redaction failed: %s", b)
	}
	task, err := f.service.InspectJobTask(ctx, f.scope, "123", "2")
	if err != nil || !strings.Contains(task.OutputError, "denied") || task.LastSuccess != 340 {
		t.Fatalf("evidence %+v %v", task, err)
	}
	page, err := f.service.JobActivity(ctx, f.scope, JobQuery{Kind: "runs", From: 100, To: 1200})
	if err != nil || page.Next != "next" {
		t.Fatalf("page %+v %v", page, err)
	}
	wrong := f.scope
	wrong.WorkspaceID = "12"
	if _, err = f.service.InspectJob(ctx, wrong, "123", false); err == nil {
		t.Fatal("followed a colliding run ID")
	}
	p, err := f.service.InspectJob(ctx, f.scope, "abc", true)
	if err != nil || len(p.Attempts) != 1 || p.Attempts[0].State != "FAILED" {
		t.Fatalf("pipeline %+v %v", p, err)
	}
	events, err := f.service.PipelineEvents(ctx, f.scope, "abc", "xyz")
	if err != nil || len(events.Events) != 1 || events.Events[0].Step != "report" {
		t.Fatalf("events %+v %v", events, err)
	}
}

func TestJobRepairOneSubmission(t *testing.T) {
	for _, status := range []int32{200, 503} {
		f := newJobFixture(t)
		f.status.Store(status)
		ctx := context.Background()
		p, err := f.service.PreviewRecovery(ctx, RecoveryRequest{f.scope, "repair", "123", "load"})
		if err != nil || !slices.Equal(p.Tasks, []string{"load", "report"}) {
			t.Fatalf("preview %+v %v", p, err)
		}
		result, err := f.service.SubmitRecovery(ctx, p.Ticket, true, "")
		if err != nil || result.Unknown != (status == 503) || status == 200 && result.RepairID != "9007199254740993" {
			t.Fatalf("submission %+v %v", result, err)
		}
		if _, err = f.service.SubmitRecovery(ctx, p.Ticket, true, ""); err == nil || f.posts.Load() != 1 {
			t.Fatal("duplicate submission")
		}
	}
}

func TestJobRecoveryDeniedBeforeMutation(t *testing.T) {
	f := newJobFixture(t)
	ctx := context.Background()
	req := RecoveryRequest{f.scope, "cancel", "123", ""}
	f.running.Store(true)
	p, err := f.service.PreviewRecovery(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	f.running.Store(false)
	if _, err = f.service.SubmitRecovery(ctx, p.Ticket, true, ""); err == nil {
		t.Fatal("cancelled completed run")
	}
	req.Action = "rerun"
	p, err = f.service.PreviewRecovery(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if err = f.service.store.SetMeta("dev", settings.WorkspaceMeta{Security: settings.SecurityPrefs{ReadOnly: true}}); err != nil {
		t.Fatal(err)
	}
	if _, err = f.service.SubmitRecovery(ctx, p.Ticket, true, ""); err == nil {
		t.Fatal("policy change ignored")
	}
	if _, err = f.service.PreviewRecovery(ctx, req); err == nil {
		t.Fatal("read-only preview")
	}
	if f.posts.Load() != 0 {
		t.Fatal("mutation reached server")
	}
}

func TestJobSourceRequiresWorkspacePath(t *testing.T) {
	for _, tc := range []struct{ path, want string }{{"a/dup", ""}, {"/dir/../other", ""}, {"/Users/a/notebook", "/Users/a/notebook"}, {"/Workspace/Users/a/notebook", "/Users/a/notebook"}} {
		got := taskSource(jobs.RunTask{NotebookTask: &jobs.NotebookTask{NotebookPath: tc.path}})
		if got != tc.want {
			t.Fatalf("%q -> %q", tc.path, got)
		}
	}
	if taskSource(jobs.RunTask{NotebookTask: &jobs.NotebookTask{NotebookPath: "/foo", Source: "GIT"}}) != "" {
		t.Fatal("treated Git path as a workspace path")
	}
}
