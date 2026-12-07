package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"dbx-desktop/internal/nbexec"
	"dbx-desktop/internal/pykernel"
	"dbx-desktop/internal/queries"
	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/wsfiles"
)

func newTestScratchServices(t *testing.T) (*SQLService, *NotebookService, *DesktopService) {
	t.Helper()
	dir := t.TempDir()
	store := settings.New(filepath.Join(dir, "settings.json"))
	queriesRoot := filepath.Join(dir, "scratch")
	if err := store.SetQueriesDir(queriesRoot); err != nil {
		t.Fatal(err)
	}
	pool := newClientPool(filepath.Join(dir, "databrickscfg"), func() string { return "" })
	meta := queries.NewMetaStore(filepath.Join(dir, "scratchmeta"))
	sqlSvc := &SQLService{
		pool:       pool,
		store:      store,
		meta:       meta,
		historyDir: filepath.Join(dir, "history"),
		mirrorDir:  filepath.Join(dir, "workspace"),
		running:    map[string]context.CancelFunc{},
		mirrors:    map[string]*wsfiles.Mirror{},
	}
	envLock := make(chan struct{}, 1)
	envLock <- struct{}{}
	nbSvc := &NotebookService{
		pool:       pool,
		store:      store,
		meta:       meta,
		historyDir: filepath.Join(dir, "history"),
		mirrorDir:  filepath.Join(dir, "notebooks"),
		sessions:   nbexec.NewSessions(),
		kernels:    pykernel.NewPool(),
		pyRoot:     filepath.Join(dir, "python"),
		envLock:    envLock,
		running:    map[string]context.CancelFunc{},
		mirrors:    map[string]*wsfiles.Mirror{},
	}
	desktopSvc, err := NewDesktopService(store)
	if err != nil {
		t.Fatal(err)
	}
	return sqlSvc, nbSvc, desktopSvc
}

func TestScratchpadTagsSearchConvertAndExternalChange(t *testing.T) {
	sqlSvc, nbSvc, desktopSvc := newTestScratchServices(t)

	// Create SQL scratchpad, write content, tag, search, rename, detect external change.
	q, err := sqlSvc.NewQueryFile("dev")
	if err != nil {
		t.Fatal(err)
	}
	if err := sqlSvc.WriteQueryFile(q.File.Path, "SELECT * FROM sales.daily_orders"); err != nil {
		t.Fatal(err)
	}
	tags, err := sqlSvc.SetQueryTags("dev", q.File.Path, []string{"#Sales", "etl"})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(tags, []string{"etl", "sales"}) {
		t.Fatalf("tags = %v", tags)
	}

	// Rename moves tags with the file.
	renamed, err := sqlSvc.RenameQueryFile("dev", q.File.Path, "daily_sales")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(renamed.Tags, []string{"etl", "sales"}) {
		t.Fatalf("renamed tags = %v", renamed.Tags)
	}

	// External disk edit detection.
	origHash := queries.ContentHash("SELECT * FROM sales.daily_orders")
	syncSt, err := sqlSvc.CheckFileChanged(renamed.Path, origHash)
	if err != nil || syncSt.Changed {
		t.Fatalf("expected unchanged: %+v %v", syncSt, err)
	}
	if err := os.WriteFile(renamed.Path, []byte("SELECT 42 -- external edit"), 0o644); err != nil {
		t.Fatal(err)
	}
	syncSt, err = sqlSvc.CheckFileChanged(renamed.Path, origHash)
	if err != nil || !syncSt.Changed || !strings.Contains(syncSt.Content, "external edit") {
		t.Fatalf("expected external change: %+v %v", syncSt, err)
	}

	// Plain Python script vs Databricks notebook.
	sc, err := nbSvc.NewScript("dev")
	if err != nil {
		t.Fatal(err)
	}
	if sc.Format != "script" || sc.Content != "" {
		t.Fatalf("NewScript = %+v", sc)
	}
	if err := nbSvc.WriteNotebook(sc.File.Path, "import math\nprint(math.pi)\n"); err != nil {
		t.Fatal(err)
	}
	_, _ = nbSvc.SetNotebookTags("dev", sc.File.Path, []string{"sales"})

	nb, err := nbSvc.NewNotebook("dev")
	if err != nil {
		t.Fatal(err)
	}
	if nb.Format != "notebook" || !strings.HasPrefix(nb.Content, notebookHeader) {
		t.Fatalf("NewNotebook = %+v", nb)
	}
	if err := nbSvc.WriteNotebook(nb.File.Path, notebookHeader+"x = 1\n\n# COMMAND ----------\n\nprint(x)\n"); err != nil {
		t.Fatal(err)
	}

	// Unified cross-type search via DesktopService.
	allSales, err := desktopSvc.SearchAllScratchpads("dev", "", []string{"sales"})
	if err != nil {
		t.Fatal(err)
	}
	if len(allSales) != 2 {
		t.Fatalf("expected 2 files tagged 'sales' (1 sql + 1 script), got %+v", allSales)
	}
	byContent, err := desktopSvc.SearchAllScratchpads("dev", "math.pi", nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(byContent) != 1 || byContent[0].Kind != "script" || !strings.Contains(byContent[0].Snippet, "math.pi") {
		t.Fatalf("content search across scratchpads: %+v", byContent)
	}

	// Convert SQL scratchpad to a permanent local project file (move).
	projDir := filepath.Join(t.TempDir(), "my-repo")
	destSQL := filepath.Join(projDir, "queries", "daily_sales.sql")
	movedSQL, err := sqlSvc.SaveToLocalPath("dev", renamed.Path, destSQL, false)
	if err != nil {
		t.Fatal(err)
	}
	if movedSQL.File.Path != destSQL {
		t.Fatalf("movedSQL.Path = %s, want %s", movedSQL.File.Path, destSQL)
	}
	if _, err := os.Stat(renamed.Path); !os.IsNotExist(err) {
		t.Fatalf("scratch SQL should have been removed after move")
	}

	// Convert notebook to a permanent plain Python script (keepCopy=true, stripNotebookHeader=true).
	destPy := filepath.Join(projDir, "jobs", "run.py")
	exportedPy, err := nbSvc.SaveNotebookToLocalPath("dev", nb.File.Path, destPy, true, true)
	if err != nil {
		t.Fatal(err)
	}
	if exportedPy.Format != "script" || strings.Contains(exportedPy.Content, notebookHeader) {
		t.Fatalf("expected plain script without header: %+v", exportedPy)
	}
	if _, err := os.Stat(nb.File.Path); err != nil {
		t.Fatalf("scratch notebook should remain when keepCopy=true")
	}

	// PruneEmptyUntitled removes untouched empty Untitled files and leaves non-empty ones alone.
	emptyDraft, _ := sqlSvc.NewQueryFile("dev")
	pruned, err := sqlSvc.PruneEmptyUntitled("dev", emptyDraft.File.Path)
	if err != nil || !pruned {
		t.Fatalf("expected empty untitled pruned: pruned=%v err=%v", pruned, err)
	}
	if _, err := os.Stat(emptyDraft.File.Path); !os.IsNotExist(err) {
		t.Fatalf("empty untitled file still exists")
	}
}

func TestNotebookHistoryRecordsServerlessRuns(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 is not installed")
	}
	t.Setenv("DBX_KERNEL_TEST", "1")

	_, nbSvc, _ := newTestScratchServices(t)
	t.Cleanup(func() { _ = nbSvc.ServiceShutdown() })
	nbSvc.envStatusFn = func(root string) pykernel.Env {
		return pykernel.Env{Dir: pykernel.EnvDir(root), Ready: true}
	}
	nbSvc.startKernelFn = func(ctx context.Context, c pykernel.Config) (*pykernel.Kernel, error) {
		c.Python = py
		return pykernel.Start(ctx, c)
	}

	res := nbSvc.RunCell("dev", ServerlessID, "/tmp/demo.py", "print('hi history')", "h-1")
	if res.Output.Status != "finished" {
		t.Fatalf("run failed: %+v", res)
	}
	hist, err := nbSvc.NotebookHistory("dev")
	if err != nil {
		t.Fatal(err)
	}
	if len(hist) != 1 || hist[0].FileName != "demo.py" || hist[0].ComputeName != "Serverless" || hist[0].Status != "SUCCEEDED" {
		t.Fatalf("unexpected notebook history: %+v", hist)
	}
	if !strings.Contains(hist[0].OutputPreview, "hi history") {
		t.Fatalf("missing output preview: %+v", hist[0])
	}
}
