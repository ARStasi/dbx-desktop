package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/databricks/databricks-sdk-go/client"
	"github.com/databricks/databricks-sdk-go/config"
	"github.com/databricks/databricks-sdk-go/service/compute"

	"dbx-desktop/internal/nbexec"
	"dbx-desktop/internal/pykernel"
	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/wsfiles"
)

func newTestNotebookService(t *testing.T, srv *httptest.Server) (*NotebookService, *[]CellProgress, *sync.Mutex) {
	t.Helper()
	dir := t.TempDir()
	store := settings.New(filepath.Join(dir, "settings.json"))
	pool := newClientPool(filepath.Join(dir, "databrickscfg"), func() string { return "" })
	if srv != nil {
		api, err := client.New(&config.Config{Host: srv.URL, Token: "test-token"})
		if err != nil {
			t.Fatal(err)
		}
		pool.clients["dev"] = &apiClients{
			api:      api,
			clusters: compute.NewClusters(api),
		}
	}
	var pmu sync.Mutex
	var progress []CellProgress
	envLock := make(chan struct{}, 1)
	envLock <- struct{}{}
	svc := &NotebookService{
		pool:      pool,
		store:     store,
		mirrorDir: filepath.Join(dir, "notebooks"),
		sessions:  nbexec.NewSessions(),
		kernels:   pykernel.NewPool(),
		pyRoot:    filepath.Join(dir, "python"),
		envLock:   envLock,
		running:   map[string]context.CancelFunc{},
		mirrors:   map[string]*wsfiles.Mirror{},
		emit: func(p CellProgress) {
			pmu.Lock()
			progress = append(progress, p)
			pmu.Unlock()
		},
	}
	t.Cleanup(func() { _ = svc.ServiceShutdown() })
	return svc, &progress, &pmu
}

func TestServerlessAutoSetupAndReuse(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 is not installed")
	}
	t.Setenv("DBX_KERNEL_TEST", "1")

	svc, progress, pmu := newTestNotebookService(t, nil)
	var ready atomic.Bool
	var setups atomic.Int32
	svc.envStatusFn = func(root string) pykernel.Env {
		return pykernel.Env{Dir: pykernel.EnvDir(root), Ready: ready.Load()}
	}
	svc.setupEnvFn = func(ctx context.Context, root string) (pykernel.Env, error) {
		setups.Add(1)
		ready.Store(true)
		return pykernel.Env{Dir: pykernel.EnvDir(root), Ready: true}, nil
	}
	svc.startKernelFn = func(ctx context.Context, c pykernel.Config) (*pykernel.Kernel, error) {
		c.Python = py
		return pykernel.Start(ctx, c)
	}

	res1 := svc.RunCell("dev", ServerlessID, "/nb/a.py", "x = 41\nx", "run-1")
	if res1.Output.Status != "finished" || res1.Output.Text != "41" || !res1.Started {
		t.Fatalf("first run: %+v", res1)
	}
	if setups.Load() != 1 {
		t.Fatalf("setups = %d, want 1", setups.Load())
	}

	res2 := svc.RunCell("dev", ServerlessID, "/nb/a.py", "x + 1", "run-2")
	if res2.Output.Status != "finished" || res2.Output.Text != "42" || res2.Started {
		t.Fatalf("second run: %+v", res2)
	}
	if setups.Load() != 1 {
		t.Fatalf("second run should not re-run setup: setups = %d", setups.Load())
	}

	pmu.Lock()
	defer pmu.Unlock()
	var statuses []string
	for _, p := range *progress {
		if p.RunID == "run-1" {
			statuses = append(statuses, p.Status)
		}
	}
	joined := strings.Join(statuses, " | ")
	if !strings.Contains(joined, "Preparing serverless compute") ||
		!strings.Contains(joined, "Connecting to Serverless") ||
		!strings.Contains(joined, "Running on Serverless") {
		t.Fatalf("unexpected run-1 progress: %s", joined)
	}
}

func TestServerlessConcurrentSetupRunsOnce(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 is not installed")
	}
	t.Setenv("DBX_KERNEL_TEST", "1")

	svc, _, _ := newTestNotebookService(t, nil)
	var ready atomic.Bool
	var setups atomic.Int32
	svc.envStatusFn = func(root string) pykernel.Env {
		return pykernel.Env{Dir: pykernel.EnvDir(root), Ready: ready.Load()}
	}
	svc.setupEnvFn = func(ctx context.Context, root string) (pykernel.Env, error) {
		setups.Add(1)
		time.Sleep(40 * time.Millisecond)
		ready.Store(true)
		return pykernel.Env{Dir: pykernel.EnvDir(root), Ready: true}, nil
	}
	svc.startKernelFn = func(ctx context.Context, c pykernel.Config) (*pykernel.Kernel, error) {
		c.Python = py
		return pykernel.Start(ctx, c)
	}

	var wg sync.WaitGroup
	var r1, r2 CellRun
	wg.Add(2)
	go func() {
		defer wg.Done()
		r1 = svc.RunCell("dev", ServerlessID, "/nb/a.py", "1 + 1", "c-1")
	}()
	go func() {
		defer wg.Done()
		r2 = svc.RunCell("dev", ServerlessID, "/nb/b.py", "2 + 2", "c-2")
	}()
	wg.Wait()

	if r1.Output.Status != "finished" || r1.Output.Text != "2" {
		t.Fatalf("r1: %+v", r1)
	}
	if r2.Output.Status != "finished" || r2.Output.Text != "4" {
		t.Fatalf("r2: %+v", r2)
	}
	if setups.Load() != 1 {
		t.Fatalf("concurrent runs invoked setup %d times, want 1", setups.Load())
	}
}

func TestServerlessCancelDuringSetup(t *testing.T) {
	svc, _, _ := newTestNotebookService(t, nil)
	started := make(chan struct{})
	svc.envStatusFn = func(root string) pykernel.Env {
		return pykernel.Env{Dir: pykernel.EnvDir(root), Ready: false}
	}
	svc.setupEnvFn = func(ctx context.Context, root string) (pykernel.Env, error) {
		close(started)
		<-ctx.Done()
		return pykernel.Env{}, ctx.Err()
	}

	done := make(chan CellRun, 1)
	go func() {
		done <- svc.RunCell("dev", ServerlessID, "/nb/a.py", "1", "cancel-setup")
	}()
	<-started
	svc.CancelCell("cancel-setup")
	res := <-done
	if res.Output.Status != "cancelled" {
		t.Fatalf("got %+v, want cancelled", res)
	}
}

func TestServerlessMissingToolErrorIncludesDetail(t *testing.T) {
	svc, _, _ := newTestNotebookService(t, nil)
	svc.envStatusFn = func(root string) pykernel.Env {
		return pykernel.Env{Dir: pykernel.EnvDir(root), Ready: false}
	}
	svc.setupEnvFn = func(ctx context.Context, root string) (pykernel.Env, error) {
		return pykernel.Env{}, &pykernel.MissingToolError{
			Python:      "3.12",
			InstallHelp: []string{"brew install uv"},
		}
	}

	res := svc.RunCell("dev", ServerlessID, "/nb/a.py", "1", "missing-tool")
	if res.Output.Status != "failed" || !strings.Contains(res.Output.Error, "uv") || !strings.Contains(res.Output.Detail, "brew install uv") {
		t.Fatalf("unexpected missing tool result: %+v", res)
	}
}

func withFastClusterPoll(t *testing.T) {
	t.Helper()
	oldStart, oldMax, oldGrace := clusterPollStart, clusterPollMax, clusterStartGrace
	clusterPollStart = 5 * time.Millisecond
	clusterPollMax = 10 * time.Millisecond
	clusterStartGrace = 30 * time.Millisecond
	t.Cleanup(func() {
		clusterPollStart, clusterPollMax, clusterStartGrace = oldStart, oldMax, oldGrace
	})
}

func TestClusterAutoStartsTerminatedClusterAndRunsCell(t *testing.T) {
	withFastClusterPoll(t)

	var mu sync.Mutex
	states := []string{"TERMINATED", "TERMINATED", "PENDING", "RUNNING"}
	stateIdx := 0
	starts := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/2.0/clusters/get", "/api/2.1/clusters/get":
			mu.Lock()
			st := states[stateIdx]
			if stateIdx < len(states)-1 {
				stateIdx++
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cluster_id":   "cl-1",
				"cluster_name": "Analytics",
				"state":        st,
			})
		case "/api/2.0/clusters/start", "/api/2.1/clusters/start":
			mu.Lock()
			starts++
			mu.Unlock()
			_, _ = w.Write([]byte(`{}`))
		case "/api/1.2/contexts/create":
			_, _ = w.Write([]byte(`{"id":"ctx-1"}`))
		case "/api/1.2/contexts/status":
			_, _ = w.Write([]byte(`{"status":"Running"}`))
		case "/api/1.2/contexts/destroy":
			_, _ = w.Write([]byte(`{}`))
		case "/api/1.2/commands/execute":
			_, _ = w.Write([]byte(`{"id":"cmd-1"}`))
		case "/api/1.2/commands/status":
			_, _ = w.Write([]byte(`{"id":"cmd-1","status":"Finished","results":{"resultType":"text","data":"hello\n"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	svc, progress, pmu := newTestNotebookService(t, srv)
	res := svc.RunCell("dev", "cl-1", "/nb/a.py", "print('hello')", "run-cl-1")
	if res.Output.Status != "finished" || res.Output.Text != "hello\n" || !res.Started {
		t.Fatalf("got %+v", res)
	}
	if starts != 1 {
		t.Fatalf("cluster start called %d times, want 1", starts)
	}

	pmu.Lock()
	defer pmu.Unlock()
	var statuses []string
	for _, p := range *progress {
		statuses = append(statuses, p.Status)
	}
	joined := strings.Join(statuses, " | ")
	if !strings.Contains(joined, "Starting Analytics") ||
		!strings.Contains(joined, "Starting Python session on Analytics") ||
		!strings.Contains(joined, "Running on Analytics") {
		t.Fatalf("unexpected cluster progress: %s", joined)
	}
}

func TestClusterWaitsWhenAlreadyPendingWithoutCallingStart(t *testing.T) {
	withFastClusterPoll(t)

	var mu sync.Mutex
	states := []string{"PENDING", "PENDING", "RUNNING"}
	stateIdx := 0
	starts := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/2.0/clusters/get", "/api/2.1/clusters/get":
			mu.Lock()
			st := states[stateIdx]
			if stateIdx < len(states)-1 {
				stateIdx++
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cluster_id":   "cl-1",
				"cluster_name": "Analytics",
				"state":        st,
			})
		case "/api/2.0/clusters/start", "/api/2.1/clusters/start":
			mu.Lock()
			starts++
			mu.Unlock()
			_, _ = w.Write([]byte(`{}`))
		case "/api/1.2/contexts/create":
			_, _ = w.Write([]byte(`{"id":"ctx-1"}`))
		case "/api/1.2/contexts/status":
			_, _ = w.Write([]byte(`{"status":"Running"}`))
		case "/api/1.2/contexts/destroy":
			_, _ = w.Write([]byte(`{}`))
		case "/api/1.2/commands/execute":
			_, _ = w.Write([]byte(`{"id":"cmd-1"}`))
		case "/api/1.2/commands/status":
			_, _ = w.Write([]byte(`{"id":"cmd-1","status":"Finished","results":{"resultType":"text","data":"ok"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	svc, _, _ := newTestNotebookService(t, srv)
	res := svc.RunCell("dev", "cl-1", "/nb/a.py", "'ok'", "run-pending")
	if res.Output.Status != "finished" || res.Output.Text != "ok" {
		t.Fatalf("got %+v", res)
	}
	if starts != 0 {
		t.Fatalf("Start should not be called for a pending cluster, got %d", starts)
	}
}

func TestClusterCancelWhileStarting(t *testing.T) {
	withFastClusterPoll(t)

	polled := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/2.0/clusters/get", "/api/2.1/clusters/get":
			select {
			case polled <- struct{}{}:
			default:
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cluster_id":   "cl-1",
				"cluster_name": "Analytics",
				"state":        "PENDING",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	svc, _, _ := newTestNotebookService(t, srv)
	done := make(chan CellRun, 1)
	go func() {
		done <- svc.RunCell("dev", "cl-1", "/nb/a.py", "1", "cancel-cl")
	}()
	select {
	case <-polled:
	case res := <-done:
		t.Fatalf("finished before polling: %+v", res)
	}
	svc.CancelCell("cancel-cl")
	res := <-done
	if res.Output.Status != "cancelled" {
		t.Fatalf("got %+v, want cancelled", res)
	}
}

func TestClusterReportsStartupFailure(t *testing.T) {
	withFastClusterPoll(t)

	var mu sync.Mutex
	states := []string{"PENDING", "TERMINATED"}
	stateIdx := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/2.0/clusters/get", "/api/2.1/clusters/get":
			mu.Lock()
			st := states[stateIdx]
			if stateIdx < len(states)-1 {
				stateIdx++
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cluster_id":    "cl-1",
				"cluster_name":  "Analytics",
				"state":         st,
				"state_message": "Cloud provider quota exceeded",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	svc, _, _ := newTestNotebookService(t, srv)
	res := svc.RunCell("dev", "cl-1", "/nb/a.py", "1", "fail-cl")
	if res.Output.Status != "failed" || !strings.Contains(res.Output.Error, "Cloud provider quota exceeded") {
		t.Fatalf("got %+v", res)
	}
}

func TestNotebookStateIgnoresLegacyServerlessVersion(t *testing.T) {
	dir := t.TempDir()
	settingsPath := filepath.Join(dir, "settings.json")
	legacy := `{"notebooks":{"dev":{"clusterId":"serverless","serverlessVersion":3,"tabs":[],"activeTab":""}}}`
	if err := os.WriteFile(settingsPath, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	store := settings.New(settingsPath)
	st, _, err := store.Notebooks("dev")
	if err != nil || st.ClusterID != ServerlessID {
		t.Fatalf("got %+v, err=%v", st, err)
	}
}
