package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/databricks/databricks-sdk-go/service/compute"
	"github.com/databricks/databricks-sdk-go/service/iam"
	"github.com/databricks/databricks-sdk-go/service/workspace"
	"github.com/wailsapp/wails/v3/pkg/application"

	"dbx-desktop/internal/nbexec"
	"dbx-desktop/internal/pykernel"
	"dbx-desktop/internal/queries"
	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/wsfiles"
)

// notebookHeader starts every notebook in Databricks source format.
const notebookHeader = "# Databricks notebook source\n"

// NotebookTab is an open notebook or Python script file with its content.
type NotebookTab struct {
	File    queries.File `json:"file"`
	Content string       `json:"content"`
	// Format is "notebook" (Databricks source format) or "script" (plain .py).
	Format string   `json:"format"`
	Hash   string   `json:"hash,omitempty"`
	Tags   []string `json:"tags,omitempty"`
	// Remote is set when the file is the local copy of a workspace notebook or file.
	Remote *RemoteFile `json:"remote,omitempty"`
}

// ServerlessID is the compute choice for serverless, in place of a cluster ID.
const ServerlessID = "serverless"

// NotebookViewState is what the notebook view restores when it opens.
type NotebookViewState struct {
	// Dir is the folder new notebooks are created in for this workspace.
	Dir string `json:"dir"`
	// ClusterID is the chosen compute: a cluster ID, or "serverless".
	ClusterID string        `json:"clusterId"`
	Tabs      []NotebookTab `json:"tabs"`
	ActiveTab string        `json:"activeTab"`
	// Trash is true when deleted notebooks go to the system trash.
	Trash bool `json:"trash"`
	// Sessions maps each open notebook with a live Python session to the
	// cluster it runs on, or "serverless". Sessions outlive the view, so they survive
	// switching views or workspaces until the app quits.
	Sessions map[string]string `json:"sessions"`
}

// Cluster is an all-purpose cluster notebooks can run on.
type Cluster struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	State        string `json:"state"`
	StateMessage string `json:"stateMessage"`
	// Runtime is the Databricks Runtime version key, such as 15.4.x-scala2.12.
	Runtime string `json:"runtime"`
	// AccessMode is the data_security_mode, such as USER_ISOLATION.
	AccessMode string `json:"accessMode"`
	// SingleUser is who a dedicated cluster is assigned to.
	SingleUser string `json:"singleUser"`
	Creator    string `json:"creator"`
	// Workers describes the size, such as "2–8 workers" or "Single node".
	Workers string `json:"workers"`
	// AutoStopMinutes is the inactivity timeout, 0 when it never stops.
	AutoStopMinutes int `json:"autoStopMinutes"`
}

// CellProgress reports what a running cell is waiting on before code executes,
// such as starting a cluster or preparing serverless compute.
type CellProgress struct {
	RunID           string `json:"runId"`
	Status          string `json:"status"`
	RefreshClusters bool   `json:"refreshClusters,omitempty"`
}

// CellRun is the result of running one cell.
type CellRun struct {
	Output nbexec.Output `json:"output"`
	// Started is true when this run began a new Python session.
	Started bool `json:"started"`
	// Lost is true when the notebook's previous session had ended on the
	// cluster, so variables from earlier cells are gone.
	Lost bool `json:"lost"`
}

// NotebookService backs the notebook view: notebook files, clusters, running
// cells on all-purpose clusters or serverless compute, and workspace notebooks.
type NotebookService struct {
	ws         *WorkspaceService
	pool       *clientPool
	store      *settings.Store
	meta       *queries.MetaStore
	historyDir string
	mirrorDir  string
	sessions   *nbexec.Sessions
	// kernels hold serverless sessions: local Python with Databricks Connect.
	kernels *pykernel.Pool
	// pyRoot holds the managed local Python runtime for serverless.
	pyRoot  string
	envLock chan struct{}

	// Optional hooks for tests.
	emit          func(CellProgress)
	envStatusFn   func(root string) pykernel.Env
	setupEnvFn    func(ctx context.Context, root string) (pykernel.Env, error)
	startKernelFn func(ctx context.Context, c pykernel.Config) (*pykernel.Kernel, error)

	mu      sync.Mutex
	running map[string]context.CancelFunc
	mirrors map[string]*wsfiles.Mirror
}

var (
	clusterPollStart  = 2 * time.Second
	clusterPollMax    = 5 * time.Second
	clusterStartGrace = 15 * time.Second
	clusterStartWait  = 20 * time.Minute
)

// NewNotebookService shares the workspace service's clients and settings.
func NewNotebookService(ws *WorkspaceService) (*NotebookService, error) {
	settingsPath, err := settings.DefaultPath()
	if err != nil {
		return nil, err
	}
	baseDir := filepath.Dir(settingsPath)
	envLock := make(chan struct{}, 1)
	envLock <- struct{}{}
	return &NotebookService{
		ws:         ws,
		pool:       ws.pool,
		store:      ws.store,
		meta:       queries.NewMetaStore(filepath.Join(baseDir, "scratchmeta")),
		historyDir: filepath.Join(baseDir, "history"),
		mirrorDir:  filepath.Join(baseDir, "notebooks"),
		sessions:   nbexec.NewSessions(),
		kernels:    pykernel.NewPool(),
		pyRoot:     filepath.Join(baseDir, "python"),
		envLock:    envLock,
		running:    map[string]context.CancelFunc{},
		mirrors:    map[string]*wsfiles.Mirror{},
	}, nil
}

func (s *NotebookService) emitProgress(runID, status string, refreshClusters bool) {
	if runID == "" || status == "" {
		return
	}
	p := CellProgress{RunID: runID, Status: status, RefreshClusters: refreshClusters}
	if s.emit != nil {
		s.emit(p)
		return
	}
	if app := application.Get(); app != nil {
		app.Event.Emit("notebook-cell-progress", p)
	}
}

func (s *NotebookService) registerRun(runID string) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	if runID != "" {
		s.mu.Lock()
		s.running[runID] = cancel
		s.mu.Unlock()
	}
	return ctx, cancel
}

func (s *NotebookService) finishRun(runID string, cancel context.CancelFunc) {
	if runID != "" {
		s.mu.Lock()
		delete(s.running, runID)
		s.mu.Unlock()
	}
	cancel()
}

// ServiceShutdown ends every Python session when the app quits, so contexts
// are not left behind on clusters.
func (s *NotebookService) ServiceShutdown() error {
	s.mu.Lock()
	for _, cancel := range s.running {
		cancel()
	}
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		s.kernels.EndAll(ctx)
	}()
	s.sessions.EndMatching(ctx, func(string) bool { return true })
	wg.Wait()
	return nil
}

func sessionKey(profile, notebookPath string) string {
	return profile + "\x00" + filepath.Clean(notebookPath)
}

func (s *NotebookService) dir(profile string) (string, error) {
	_, root, err := s.store.Notebooks(profile)
	if err != nil {
		return "", err
	}
	if root == "" {
		if root, err = queries.DefaultRoot(); err != nil {
			return "", err
		}
	}
	return filepath.Join(queries.Dir(root, profile), "notebooks"), nil
}

func (s *NotebookService) mirror(profile string) *wsfiles.Mirror {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.mirrors[profile]
	if !ok {
		m = wsfiles.NewNotebooks(queries.Dir(s.mirrorDir, profile))
		s.mirrors[profile] = m
	}
	return m
}

func (s *NotebookService) remoteInfo(profile, localPath, content string) *RemoteFile {
	l, ok, err := s.mirror(profile).Lookup(localPath)
	if err != nil || !ok {
		return nil
	}
	return &RemoteFile{Path: l.RemotePath, ModifiedAt: l.ModifiedAt, Unsaved: wsfiles.Hash(content) != l.Hash, Kind: l.Kind}
}

// ---------- Notebook files ----------

// State returns the saved notebook view state for a workspace. Tabs whose
// files no longer exist are dropped.
func (s *NotebookService) State(profile string) (NotebookViewState, error) {
	out := NotebookViewState{Tabs: []NotebookTab{}, Sessions: map[string]string{}}
	st, _, err := s.store.Notebooks(profile)
	if err != nil {
		return out, err
	}
	if out.Dir, err = s.dir(profile); err != nil {
		return out, err
	}
	out.ClusterID = st.ClusterID
	if out.ClusterID == "" {
		if meta, err := s.store.Meta(profile); err == nil && meta.Execution.DefaultClusterID != "" {
			out.ClusterID = meta.Execution.DefaultClusterID
		}
	}
	out.Trash = queries.HasTrash()
	for _, p := range st.Tabs {
		tab, err := s.OpenNotebook(p)
		if err != nil {
			continue
		}
		tab.Remote = s.remoteInfo(profile, p, tab.Content)
		if s.meta != nil {
			tab.Tags = s.meta.GetTags(profile, p)
			tab.File.Tags = tab.Tags
		}
		out.Tabs = append(out.Tabs, tab)
		if p == st.ActiveTab {
			out.ActiveTab = p
		}
		if c := s.sessions.Active(sessionKey(profile, p)); c != "" {
			out.Sessions[p] = c
		} else if s.kernels.Active(sessionKey(profile, p)) {
			out.Sessions[p] = ServerlessID
		}
	}
	return out, nil
}

// SaveState remembers the chosen compute and which notebooks are open.
func (s *NotebookService) SaveState(profile, clusterID string, tabs []string, activeTab string) error {
	if tabs == nil {
		tabs = []string{}
	}
	return s.store.SetNotebooks(profile, settings.NotebookState{
		ClusterID: clusterID,
		Tabs:      tabs,
		ActiveTab: activeTab,
	})
}

// NewNotebook creates Untitled-N.py, an empty Python notebook, in the
// workspace's notebook folder.
func (s *NotebookService) NewNotebook(profile string) (NotebookTab, error) {
	dir, err := s.dir(profile)
	if err != nil {
		return NotebookTab{}, err
	}
	f, err := queries.NewUntitledExt(dir, queries.Notebook, notebookHeader)
	f.Kind = "notebook"
	return NotebookTab{File: f, Content: notebookHeader, Format: "notebook", Hash: queries.ContentHash(notebookHeader)}, cleanFileErr(err)
}

// NewScript creates Untitled-N.py, an empty plain Python script without a
// Databricks notebook header, in the workspace's notebook folder.
func (s *NotebookService) NewScript(profile string) (NotebookTab, error) {
	dir, err := s.dir(profile)
	if err != nil {
		return NotebookTab{}, err
	}
	f, err := queries.NewUntitledExt(dir, queries.Notebook, "")
	f.Kind = "script"
	return NotebookTab{File: f, Content: "", Format: "script", Hash: queries.ContentHash("")}, cleanFileErr(err)
}

// ListNotebooks lists the notebooks and Python scripts in the workspace's
// folder, newest first, with kind and stored tags attached.
func (s *NotebookService) ListNotebooks(profile string) ([]queries.File, error) {
	dir, err := s.dir(profile)
	if err != nil {
		return nil, err
	}
	files, err := queries.ListExt(dir, queries.Notebook)
	if err != nil {
		return nil, err
	}
	for i := range files {
		files[i].Kind = queries.DetectPythonKind(files[i].Path)
	}
	return s.meta.Apply(profile, files), nil
}

// SearchNotebooks searches scratch notebooks and Python scripts by filename,
// tags, and file content.
func (s *NotebookService) SearchNotebooks(profile, query string, tags []string) ([]queries.File, error) {
	files, err := s.ListNotebooks(profile)
	if err != nil {
		return nil, err
	}
	return queries.Search(files, query, tags), nil
}

// AllNotebookTags returns every unique tag used across scratch Python files.
func (s *NotebookService) AllNotebookTags(profile string) ([]string, error) {
	files, err := s.ListNotebooks(profile)
	if err != nil {
		return nil, err
	}
	return s.meta.AllTags(profile, files), nil
}

// SetNotebookTags updates the tags attached to a Python scratchpad file.
func (s *NotebookService) SetNotebookTags(profile, path string, tags []string) ([]string, error) {
	return s.meta.SetTags(profile, path, tags)
}

// OpenNotebook reads a .py notebook or script from anywhere on disk.
func (s *NotebookService) OpenNotebook(p string) (NotebookTab, error) {
	content, err := queries.ReadExt(p, queries.Notebook)
	if err != nil {
		return NotebookTab{}, cleanFileErr(err)
	}
	st, err := os.Stat(p)
	if err != nil {
		return NotebookTab{}, cleanFileErr(err)
	}
	format := "script"
	if queries.IsNotebookContent(content) {
		format = "notebook"
	}
	return NotebookTab{
		File:    queries.File{Path: p, Name: filepath.Base(p), Modified: st.ModTime().UnixMilli(), Kind: format},
		Content: content,
		Format:  format,
		Hash:    queries.ContentHash(content),
	}, nil
}

// OpenNotebookWithLink reads a notebook or script and attaches workspace link
// and stored tags.
func (s *NotebookService) OpenNotebookWithLink(profile, p string) (NotebookTab, error) {
	tab, err := s.OpenNotebook(p)
	if err != nil {
		return tab, err
	}
	tab.Remote = s.remoteInfo(profile, p, tab.Content)
	if s.meta != nil {
		tab.Tags = s.meta.GetTags(profile, p)
		tab.File.Tags = tab.Tags
	}
	return tab, nil
}

// WriteNotebook saves a notebook or script's source to its file.
func (s *NotebookService) WriteNotebook(p, content string) error {
	return cleanFileErr(queries.WriteExt(p, queries.Notebook, content))
}

// CheckNotebookChanged checks whether a local .py file changed on disk since
// the app last read or wrote knownHash.
func (s *NotebookService) CheckNotebookChanged(path, knownHash string) (FileSyncStatus, error) {
	content, err := queries.ReadExt(path, queries.Notebook)
	if errors.Is(err, os.ErrNotExist) {
		return FileSyncStatus{Missing: true}, nil
	}
	if err != nil {
		return FileSyncStatus{}, cleanFileErr(err)
	}
	st, err := os.Stat(path)
	if err != nil {
		return FileSyncStatus{}, cleanFileErr(err)
	}
	h := queries.ContentHash(content)
	if h == knownHash {
		return FileSyncStatus{Changed: false, Modified: st.ModTime().UnixMilli(), Hash: h}, nil
	}
	return FileSyncStatus{Changed: true, Content: content, Modified: st.ModTime().UnixMilli(), Hash: h}, nil
}

// RenameNotebook renames a notebook or script file within its folder. Its
// Python session and tags move with it.
func (s *NotebookService) RenameNotebook(profile, p, newName string) (queries.File, error) {
	f, err := queries.RenameExt(p, queries.Notebook, newName)
	if err != nil {
		return f, cleanFileErr(err)
	}
	f.Kind = queries.DetectPythonKind(f.Path)
	s.sessions.Rename(sessionKey(profile, p), sessionKey(profile, f.Path))
	s.kernels.Rename(sessionKey(profile, p), sessionKey(profile, f.Path))
	if s.meta != nil && profile != "" {
		_ = s.meta.Rename(profile, p, f.Path)
		f.Tags = s.meta.GetTags(profile, f.Path)
	}
	return f, nil
}

// DeleteNotebooks moves notebooks in the workspace's notebook folder to the
// trash, or removes them where there is none, and ends their sessions.
func (s *NotebookService) DeleteNotebooks(profile string, paths []string) (DeleteResult, error) {
	out := DeleteResult{Deleted: []string{}, Errors: []string{}}
	dir, err := s.dir(profile)
	if err != nil {
		return out, err
	}
	for _, p := range paths {
		if err := queries.DeleteExt(dir, p, queries.Notebook); err != nil {
			out.Errors = append(out.Errors, cleanFileErr(err).Error())
			continue
		}
		go s.EndSession(profile, p)
		out.Deleted = append(out.Deleted, p)
	}
	if s.meta != nil && len(out.Deleted) > 0 {
		_ = s.meta.Delete(profile, out.Deleted...)
	}
	return out, nil
}

// PruneEmptyUntitled removes an untouched empty Untitled-N.py file inside the
// workspace's scratch notebooks folder.
func (s *NotebookService) PruneEmptyUntitled(profile, path string) (bool, error) {
	dir, err := s.dir(profile)
	if err != nil {
		return false, err
	}
	if !queries.IsEmptyUntitled(dir, path, queries.Notebook) {
		return false, nil
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, cleanFileErr(err)
	}
	if s.meta != nil {
		_ = s.meta.Delete(profile, path)
	}
	return true, nil
}

// ConvertNotebookToLocalFile prompts for a destination path and saves the
// scratchpad as a permanent local .py file (optionally stripping Databricks
// notebook headers into a clean Python script).
func (s *NotebookService) ConvertNotebookToLocalFile(profile, localPath string, stripNotebookHeader, keepCopy bool) (NotebookTab, error) {
	app := application.Get()
	if app == nil {
		return NotebookTab{}, errors.New("the file dialog is not available")
	}
	suggested := filepath.Base(localPath)
	dest, err := app.Dialog.SaveFile().
		SetFilename(suggested).
		AddFilter("Python files", "*.py").
		PromptForSingleSelection()
	if err != nil || dest == "" {
		return NotebookTab{}, err
	}
	if !strings.EqualFold(filepath.Ext(dest), queries.Notebook) {
		dest += queries.Notebook
	}
	return s.SaveNotebookToLocalPath(profile, localPath, dest, stripNotebookHeader, keepCopy)
}

// SaveNotebookToLocalPath copies or moves a local Python scratchpad to destPath.
func (s *NotebookService) SaveNotebookToLocalPath(profile, localPath, destPath string, stripNotebookHeader, keepCopy bool) (NotebookTab, error) {
	content, err := queries.ReadExt(localPath, queries.Notebook)
	if err != nil {
		return NotebookTab{}, cleanFileErr(err)
	}
	if stripNotebookHeader {
		content = queries.StripNotebookFormat(content)
	}
	if err := queries.WriteExt(destPath, queries.Notebook, content); err != nil {
		return NotebookTab{}, cleanFileErr(err)
	}
	same := filepath.Clean(localPath) == filepath.Clean(destPath)
	if !same && !keepCopy {
		s.sessions.Rename(sessionKey(profile, localPath), sessionKey(profile, destPath))
		s.kernels.Rename(sessionKey(profile, localPath), sessionKey(profile, destPath))
		if scratch, err := s.dir(profile); err == nil && wsfiles.Within(scratch, localPath) {
			_ = os.Remove(localPath)
			if s.meta != nil {
				_ = s.meta.Rename(profile, localPath, destPath)
			}
		}
	} else if !same && s.meta != nil {
		if tags := s.meta.GetTags(profile, localPath); len(tags) > 0 {
			_, _ = s.meta.SetTags(profile, destPath, tags)
		}
	}
	return s.OpenNotebookWithLink(profile, destPath)
}

// PickNotebook shows the native open dialog for a .py notebook. It returns
// an empty path when the user cancels.
func (s *NotebookService) PickNotebook() (string, error) {
	app := application.Get()
	if app == nil {
		return "", errors.New("the file dialog is not available")
	}
	return app.Dialog.OpenFile().
		SetTitle("Open notebook").
		AddFilter("Python notebooks", "*.py").
		CanChooseFiles(true).
		PromptForSingleSelection()
}

// ---------- Clusters ----------

// ListClusters returns the all-purpose clusters in the workspace, running
// ones first. Job and pipeline clusters are left out, since cells cannot run
// on them.
func (s *NotebookService) ListClusters(profile string) ([]Cluster, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return nil, remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	list, err := c.clusters.ListAll(ctx, compute.ListClustersRequest{
		FilterBy: &compute.ListClustersFilterBy{
			ClusterSources: []compute.ClusterSource{compute.ClusterSourceUi, compute.ClusterSourceApi},
		},
	})
	if err != nil {
		return nil, remoteErr(err)
	}
	out := make([]Cluster, 0, len(list))
	for _, d := range list {
		if d.ClusterSource != "" && d.ClusterSource != compute.ClusterSourceUi && d.ClusterSource != compute.ClusterSourceApi {
			continue
		}
		out = append(out, toCluster(d))
	}
	sort.SliceStable(out, func(i, j int) bool {
		ri, rj := clusterRank(out[i].State), clusterRank(out[j].State)
		if ri != rj {
			return ri < rj
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

func toCluster(d compute.ClusterDetails) Cluster {
	cl := Cluster{
		ID:              d.ClusterId,
		Name:            d.ClusterName,
		State:           string(d.State),
		StateMessage:    d.StateMessage,
		Runtime:         d.SparkVersion,
		AccessMode:      string(d.DataSecurityMode),
		SingleUser:      d.SingleUserName,
		Creator:         d.CreatorUserName,
		AutoStopMinutes: d.AutoterminationMinutes,
	}
	switch {
	case d.Autoscale != nil:
		cl.Workers = fmt.Sprintf("%d–%d workers", d.Autoscale.MinWorkers, d.Autoscale.MaxWorkers)
	case d.NumWorkers == 0:
		cl.Workers = "Single node"
	case d.NumWorkers == 1:
		cl.Workers = "1 worker"
	default:
		cl.Workers = fmt.Sprintf("%d workers", d.NumWorkers)
	}
	return cl
}

func clusterRank(state string) int {
	switch state {
	case "RUNNING", "RESIZING":
		return 0
	case "PENDING", "RESTARTING":
		return 1
	default:
		return 2
	}
}

// StartCluster asks a terminated cluster to start. It returns once the
// request is accepted, not when the cluster is running.
func (s *NotebookService) StartCluster(profile, id string) error {
	c, err := s.pool.get(profile)
	if err != nil {
		return remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	if _, err := c.clusters.Start(ctx, compute.StartCluster{ClusterId: id}); err != nil {
		return remoteErr(err)
	}
	return nil
}

// ---------- Running cells ----------

// RunCell runs Python code in the notebook's session on a cluster or
// serverless compute, preparing the compute and starting a session as needed.
// runID is chosen by the caller so it can cancel the run with CancelCell.
func (s *NotebookService) RunCell(profile, clusterID, notebookPath, code, runID string) CellRun {
	if strings.TrimSpace(code) == "" {
		return CellRun{Output: nbexec.Failed("The cell is empty.")}
	}
	if clusterID == "" {
		return CellRun{Output: nbexec.Failed("Choose a cluster or serverless first.")}
	}
	if clusterID == ServerlessID {
		return s.runServerless(profile, notebookPath, code, runID)
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return CellRun{Output: nbexec.Failed(cleanErr(err))}
	}

	ctx, cancel := s.registerRun(runID)
	defer s.finishRun(runID, cancel)

	clusterName, err := s.ensureClusterRunning(ctx, c, clusterID, runID)
	if err != nil {
		if ctx.Err() != nil {
			return CellRun{Output: cancelledOutput()}
		}
		return CellRun{Output: nbexec.Failed(cleanErr(err))}
	}

	key := sessionKey(profile, notebookPath)
	// A notebook runs on one compute at a time; leaving serverless ends its session.
	s.kernels.End(ctx, key)
	out, info, err := s.sessions.RunWithStatus(ctx, c.api, key, clusterID, code, func(phase string) {
		switch phase {
		case "starting":
			s.emitProgress(runID, fmt.Sprintf("Starting Python session on %s…", clusterName), false)
		case "running":
			s.emitProgress(runID, fmt.Sprintf("Running on %s", clusterName), false)
		}
	})
	if err != nil {
		if ctx.Err() != nil {
			res := cancelledOutput()
			s.recordHistory(profile, clusterID, clusterName, notebookPath, "python", code, res)
			return CellRun{Output: res, Started: info.Started, Lost: info.Lost}
		}
		res := nbexec.Failed(cleanErr(err))
		s.recordHistory(profile, clusterID, clusterName, notebookPath, "python", code, res)
		return CellRun{Output: res, Started: info.Started, Lost: info.Lost}
	}
	s.recordHistory(profile, clusterID, clusterName, notebookPath, "python", code, out)
	return CellRun{Output: out, Started: info.Started, Lost: info.Lost}
}

func (s *NotebookService) recordHistory(profile, computeID, computeName, notebookPath, kind, code string, out nbexec.Output) {
	if s.historyDir == "" || strings.TrimSpace(code) == "" {
		return
	}
	status := strings.ToUpper(out.Status)
	switch status {
	case "FINISHED":
		status = "SUCCEEDED"
	case "ERROR":
		status = "FAILED"
	case "CANCELLED":
		status = "CANCELED"
	}
	preview := strings.TrimSpace(out.Text)
	if preview == "" && len(out.Rows) > 0 {
		preview = fmt.Sprintf("%d rows", len(out.Rows))
	} else if len(preview) > 200 {
		preview = preview[:200] + "…"
	}
	errMsg := out.Error
	if errMsg == "" && out.Status == "error" {
		errMsg = strings.TrimSpace(out.Detail)
	}
	fileName := ""
	if notebookPath != "" {
		fileName = filepath.Base(notebookPath)
	}
	_ = queries.AppendHistory(queries.NotebookHistoryPath(s.historyDir, profile), queries.HistoryEntry{
		Time:          time.Now().UnixMilli(),
		Statement:     code,
		WarehouseID:   computeID,
		ComputeName:   computeName,
		Kind:          kind,
		FilePath:      notebookPath,
		FileName:      fileName,
		Status:        status,
		RowCount:      len(out.Rows),
		DurationMs:    out.DurationMs,
		Error:         errMsg,
		OutputPreview: preview,
	})
}

// NotebookHistory returns recent cell and script executions for a workspace,
// newest first.
func (s *NotebookService) NotebookHistory(profile string) ([]queries.HistoryEntry, error) {
	if s.historyDir == "" {
		return []queries.HistoryEntry{}, nil
	}
	return queries.ReadHistory(queries.NotebookHistoryPath(s.historyDir, profile))
}

func (s *NotebookService) ensureClusterRunning(ctx context.Context, c *apiClients, clusterID, runID string) (string, error) {
	getCluster := func() (*compute.ClusterDetails, error) {
		gctx, gcancel := context.WithTimeout(ctx, browseTimeout)
		defer gcancel()
		return c.clusters.GetByClusterId(gctx, clusterID)
	}
	d, err := getCluster()
	if err != nil {
		return "", err
	}
	name := d.ClusterName
	if name == "" {
		name = clusterID
	}
	if d.State == compute.StateRunning || d.State == compute.StateResizing {
		return name, nil
	}

	var started bool
	var sawPending bool
	var startAt time.Time
	requestStart := func() error {
		s.emitProgress(runID, fmt.Sprintf("Starting %s…", name), true)
		sctx, scancel := context.WithTimeout(ctx, browseTimeout)
		_, err := c.clusters.Start(sctx, compute.StartCluster{ClusterId: clusterID})
		scancel()
		started = true
		startAt = time.Now()
		if err != nil {
			// Another user or tab may have just started the cluster; re-check state.
			if cur, gerr := getCluster(); gerr == nil &&
				(cur.State == compute.StateRunning || cur.State == compute.StateResizing ||
					cur.State == compute.StatePending || cur.State == compute.StateRestarting) {
				d = cur
				if cur.State == compute.StatePending || cur.State == compute.StateRestarting {
					sawPending = true
				}
				return nil
			}
			return err
		}
		return nil
	}

	switch d.State {
	case compute.StateTerminated, compute.StateError:
		if err := requestStart(); err != nil {
			return "", err
		}
		if d.State == compute.StateRunning || d.State == compute.StateResizing {
			return name, nil
		}
	case compute.StatePending, compute.StateRestarting:
		started = true
		sawPending = true
		s.emitProgress(runID, fmt.Sprintf("Waiting for %s to start…", name), true)
	case compute.StateTerminating:
		s.emitProgress(runID, fmt.Sprintf("Waiting for %s to stop before starting…", name), true)
	default:
		return "", fmt.Errorf("%s is %s and cannot run cells right now", name, strings.ToLower(string(d.State)))
	}

	deadline := time.Now().Add(clusterStartWait)
	delay := clusterPollStart
	for {
		if time.Now().After(deadline) {
			return "", fmt.Errorf("%s took too long to start", name)
		}
		t := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			t.Stop()
			return "", ctx.Err()
		case <-t.C:
		}
		if delay = delay * 3 / 2; delay > clusterPollMax {
			delay = clusterPollMax
		}
		d, err = getCluster()
		if err != nil {
			return "", err
		}
		switch d.State {
		case compute.StateRunning, compute.StateResizing:
			s.emitProgress(runID, fmt.Sprintf("Starting Python session on %s…", name), true)
			return name, nil
		case compute.StatePending, compute.StateRestarting:
			sawPending = true
		case compute.StateTerminating:
			// Still stopping; wait until terminated so we can start it.
		case compute.StateTerminated, compute.StateError:
			if !started {
				if err := requestStart(); err != nil {
					return "", err
				}
				continue
			}
			if sawPending || time.Since(startAt) >= clusterStartGrace {
				msg := strings.TrimSpace(d.StateMessage)
				if msg != "" {
					return "", fmt.Errorf("%s did not start (%s): %s", name, strings.ToLower(string(d.State)), msg)
				}
				return "", fmt.Errorf("%s did not start (%s)", name, strings.ToLower(string(d.State)))
			}
		default:
			return "", fmt.Errorf("%s entered state %s", name, strings.ToLower(string(d.State)))
		}
	}
}

// CancelCell cancels a running cell started with the same runID. A cell
// waiting behind another in the same notebook is dropped without running.
func (s *NotebookService) CancelCell(runID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if cancel, ok := s.running[runID]; ok {
		cancel()
	}
}

// EndSession ends a notebook's Python session on its cluster, clearing its
// variables. The next cell run starts a new one.
func (s *NotebookService) EndSession(profile, notebookPath string) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		s.kernels.End(ctx, sessionKey(profile, notebookPath))
	}()
	s.sessions.End(ctx, sessionKey(profile, notebookPath))
	wg.Wait()
}

// ---------- Workspace notebooks ----------

// NotebookPlaces returns the user's home folder, the last folder a notebook
// was saved to and the workspace notebooks recently used from this computer.
func (s *NotebookService) NotebookPlaces(profile string) (WorkspacePlaces, error) {
	out := WorkspacePlaces{Recent: []RecentWorkspaceFile{}}
	c, err := s.pool.get(profile)
	if err != nil {
		return out, remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	me, err := c.me.Me(ctx, iam.MeRequest{})
	if err != nil {
		return out, remoteErr(err)
	}
	out.Home = "/Users/" + me.UserName
	if meta, err := s.store.Meta(profile); err == nil && meta.Execution.WorkspaceRootPath != "" {
		out.Home = meta.Execution.WorkspaceRootPath
	}
	m := s.mirror(profile)
	if out.LastFolder, _ = m.LastFolder(); out.LastFolder == "" {
		out.LastFolder = out.Home
	}
	links, err := m.Recent()
	if err != nil {
		return out, err
	}
	for _, l := range links {
		r := RecentWorkspaceFile{Path: l.RemotePath, Name: path.Base(l.RemotePath), Opened: l.Opened}
		if local, err := m.LocalPathKind(l.RemotePath, l.Kind); err == nil {
			if content, err := queries.ReadExt(local, queries.Notebook); err == nil {
				r.Unsaved = wsfiles.Hash(content) != l.Hash
			}
		}
		out.Recent = append(out.Recent, r)
	}
	return out, nil
}

// ListNotebookFolder lists the folders, Git folders, Python notebooks, and
// plain .py workspace files in a workspace folder.
func (s *NotebookService) ListNotebookFolder(profile, folder string) ([]WorkspaceItem, error) {
	folder, err := wsfiles.CleanFolder(folder)
	if err != nil {
		return nil, err
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return nil, remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	list, err := c.workspace.ListAll(ctx, workspace.ListWorkspaceRequest{Path: folder})
	if err != nil {
		if isMissing(err) {
			return nil, fmt.Errorf("%s does not exist in this workspace", folder)
		}
		return nil, remoteErr(err)
	}
	out := []WorkspaceItem{}
	for _, o := range list {
		item := WorkspaceItem{Path: o.Path, Name: path.Base(o.Path), Modified: o.ModifiedAt}
		if strings.HasPrefix(item.Name, ".") {
			continue
		}
		switch o.ObjectType {
		case workspace.ObjectTypeDirectory:
			item.Kind = "folder"
		case workspace.ObjectTypeRepo:
			item.Kind = "repo"
		case workspace.ObjectTypeNotebook:
			if o.Language != workspace.LanguagePython {
				continue
			}
			item.Kind = "file"
			item.Format = "notebook"
		case workspace.ObjectTypeFile:
			if !strings.EqualFold(path.Ext(o.Path), ".py") {
				continue
			}
			item.Kind = "file"
			item.Format = "script"
		default:
			continue
		}
		out = append(out, item)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if (out[i].Kind == "file") != (out[j].Kind == "file") {
			return out[j].Kind == "file"
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// NotebookItemKind says what is at a workspace path: "" when nothing is,
// "file" for a Python notebook, "pyfile" for a raw .py workspace file,
// otherwise folder, repo, workspace file, or notebook (in another language).
func (s *NotebookService) NotebookItemKind(profile, remotePath string) (string, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return "", remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	st, err := c.workspace.GetStatus(ctx, workspace.GetStatusRequest{Path: remotePath})
	if isMissing(err) {
		return "", nil
	}
	if err != nil {
		return "", remoteErr(err)
	}
	switch {
	case st.ObjectType == workspace.ObjectTypeNotebook && st.Language == workspace.LanguagePython:
		return "file", nil
	case st.ObjectType == workspace.ObjectTypeNotebook:
		return strings.ToLower(string(st.Language)) + " notebook", nil
	case st.ObjectType == workspace.ObjectTypeFile && strings.EqualFold(path.Ext(remotePath), ".py"):
		return "pyfile", nil
	case st.ObjectType == workspace.ObjectTypeFile:
		return "workspace file", nil
	}
	return objectKind(st.ObjectType), nil
}

// CreateNotebookWorkspaceFolder creates a new subfolder inside folder in Databricks.
func (s *NotebookService) CreateNotebookWorkspaceFolder(profile, folder, name string) (string, error) {
	return createRemoteFolder(s.pool, profile, folder, name)
}

func downloadNotebook(ctx context.Context, c *apiClients, remotePath string) (string, *workspace.ObjectInfo, string, error) {
	st, err := c.workspace.GetStatus(ctx, workspace.GetStatusRequest{Path: remotePath})
	if err != nil {
		if isMissing(err) {
			return "", nil, "", fmt.Errorf("%s no longer exists in the workspace", remotePath)
		}
		return "", nil, "", remoteErr(err)
	}
	kind := "notebook"
	switch st.ObjectType {
	case workspace.ObjectTypeNotebook:
		if st.Language != workspace.LanguagePython {
			return "", nil, "", fmt.Errorf("%s is a %s notebook; only Python notebooks can be opened", path.Base(remotePath), strings.ToLower(string(st.Language)))
		}
	case workspace.ObjectTypeFile:
		if !strings.EqualFold(path.Ext(remotePath), ".py") {
			return "", nil, "", fmt.Errorf("%s is not a Python file", remotePath)
		}
		kind = "file"
	default:
		return "", nil, "", fmt.Errorf("%s is a %s, not a notebook or Python file", remotePath, objectKind(st.ObjectType))
	}
	res, err := c.workspace.Export(ctx, workspace.ExportRequest{Path: remotePath, Format: workspace.ExportFormatSource})
	if err != nil {
		return "", nil, "", remoteErr(err)
	}
	b, err := base64.StdEncoding.DecodeString(res.Content)
	if err != nil {
		return "", nil, "", fmt.Errorf("the workspace sent %s in an unexpected form", path.Base(remotePath))
	}
	if len(b) > maxRemoteBytes {
		return "", nil, "", fmt.Errorf("%s is larger than %d MB", path.Base(remotePath), maxRemoteBytes>>20)
	}
	return string(b), st, kind, nil
}

func uploadNotebook(ctx context.Context, c *apiClients, remotePath, content string) (int64, error) {
	if !strings.HasPrefix(content, strings.TrimSpace(notebookHeader)) {
		content = notebookHeader + content
	}
	err := c.workspace.Import(ctx, workspace.Import{
		Path:      remotePath,
		Content:   base64.StdEncoding.EncodeToString([]byte(content)),
		Format:    workspace.ImportFormatSource,
		Language:  workspace.LanguagePython,
		Overwrite: true,
	})
	if err != nil {
		if isMissing(err) {
			return 0, fmt.Errorf("the folder %s does not exist in the workspace", path.Dir(remotePath))
		}
		return 0, remoteErr(err)
	}
	st, err := c.workspace.GetStatus(ctx, workspace.GetStatusRequest{Path: remotePath})
	if err != nil {
		return 0, remoteErr(err)
	}
	return st.ModifiedAt, nil
}

func (s *NotebookService) storeCopy(profile, remotePath, content string, modifiedAt int64, kind string) (NotebookTab, error) {
	m := s.mirror(profile)
	local, err := m.LocalPathKind(remotePath, kind)
	if err != nil {
		return NotebookTab{}, err
	}
	if err := queries.WriteExt(local, queries.Notebook, content); err != nil {
		return NotebookTab{}, cleanFileErr(err)
	}
	l := wsfiles.Link{RemotePath: remotePath, ModifiedAt: modifiedAt, Hash: wsfiles.Hash(content), Opened: time.Now().UnixMilli(), Kind: kind}
	if err := m.Put(l); err != nil {
		return NotebookTab{}, err
	}
	tab, err := s.OpenNotebook(local)
	if err != nil {
		return NotebookTab{}, err
	}
	tab.Remote = &RemoteFile{Path: remotePath, ModifiedAt: modifiedAt, Kind: kind}
	return tab, nil
}

// SaveNotebookToWorkspace uploads a local notebook or Python script to a
// workspace path. format is "notebook" (Databricks Python notebook) or "script"
// (raw .py workspace file). When keepLocal is false, a scratch copy is removed.
func (s *NotebookService) SaveNotebookToWorkspace(profile, localPath, folder, name, format string, keepLocal bool) (NotebookTab, error) {
	asScript := format == "script"
	var remotePath string
	var err error
	if asScript {
		remotePath, err = wsfiles.JoinPyFileName(folder, name)
	} else {
		remotePath, err = wsfiles.JoinNotebookName(folder, name)
	}
	if err != nil {
		return NotebookTab{}, err
	}
	content, err := queries.ReadExt(localPath, queries.Notebook)
	if err != nil {
		return NotebookTab{}, cleanFileErr(err)
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return NotebookTab{}, remoteErr(err)
	}
	if kind, err := s.NotebookItemKind(profile, remotePath); err != nil {
		return NotebookTab{}, err
	} else if asScript && kind != "" && kind != "pyfile" {
		return NotebookTab{}, fmt.Errorf("%s is a %s in the workspace", path.Base(remotePath), kind)
	} else if !asScript && kind != "" && kind != "file" {
		return NotebookTab{}, fmt.Errorf("%s is a %s in the workspace", path.Base(remotePath), kind)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	var modifiedAt int64
	linkKind := "notebook"
	if asScript {
		content = queries.StripNotebookFormat(content)
		modifiedAt, err = upload(ctx, c, remotePath, content)
		linkKind = "file"
	} else {
		modifiedAt, err = uploadNotebook(ctx, c, remotePath, content)
	}
	if err != nil {
		return NotebookTab{}, err
	}
	m := s.mirror(profile)
	_ = m.SetLastFolder(path.Dir(remotePath))
	tab, err := s.storeCopy(profile, remotePath, content, modifiedAt, linkKind)
	if err != nil {
		return NotebookTab{}, err
	}
	if !samePath(localPath, tab.File.Path) {
		if !keepLocal {
			s.sessions.Rename(sessionKey(profile, localPath), sessionKey(profile, tab.File.Path))
			s.kernels.Rename(sessionKey(profile, localPath), sessionKey(profile, tab.File.Path))
			if scratch, err := s.dir(profile); err == nil && wsfiles.Within(scratch, localPath) {
				_ = os.Remove(localPath)
				if s.meta != nil {
					_ = s.meta.Delete(profile, localPath)
				}
			}
		}
	}
	return tab, nil
}

func samePath(a, b string) bool { return filepath.Clean(a) == filepath.Clean(b) }

// PushNotebook saves a local copy back to its workspace notebook or .py file.
// Unless force is set it refuses when the remote item changed or was deleted.
func (s *NotebookService) PushNotebook(profile, localPath string, force bool) (PushResult, error) {
	m := s.mirror(profile)
	l, ok, err := m.Lookup(localPath)
	if err != nil {
		return PushResult{}, err
	}
	if !ok {
		return PushResult{}, errors.New("this file is not linked to a workspace notebook or file")
	}
	content, err := queries.ReadExt(localPath, queries.Notebook)
	if err != nil {
		return PushResult{}, cleanFileErr(err)
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return PushResult{}, remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	isRawFile := l.Kind == "file"
	if !force {
		st, err := c.workspace.GetStatus(ctx, workspace.GetStatusRequest{Path: l.RemotePath})
		switch {
		case isMissing(err):
			return PushResult{Status: "missing"}, nil
		case err != nil:
			return PushResult{}, remoteErr(err)
		case isRawFile && st.ObjectType != workspace.ObjectTypeFile:
			return PushResult{}, fmt.Errorf("%s is now a %s in the workspace", l.RemotePath, objectKind(st.ObjectType))
		case !isRawFile && st.ObjectType != workspace.ObjectTypeNotebook:
			return PushResult{}, fmt.Errorf("%s is now a %s in the workspace", l.RemotePath, objectKind(st.ObjectType))
		case st.ModifiedAt != l.ModifiedAt:
			return PushResult{Status: "conflict", RemoteModifiedAt: st.ModifiedAt}, nil
		}
	}
	var modifiedAt int64
	if isRawFile {
		modifiedAt, err = upload(ctx, c, l.RemotePath, content)
	} else {
		modifiedAt, err = uploadNotebook(ctx, c, l.RemotePath, content)
	}
	if err != nil {
		return PushResult{}, err
	}
	l.ModifiedAt, l.Hash, l.Opened = modifiedAt, wsfiles.Hash(content), time.Now().UnixMilli()
	if err := m.Put(l); err != nil {
		return PushResult{}, err
	}
	return PushResult{Status: "saved", Remote: &RemoteFile{Path: l.RemotePath, ModifiedAt: modifiedAt, Kind: l.Kind}}, nil
}

// OpenNotebookFromWorkspace downloads a workspace Python notebook or .py file
// and returns its tab. A local copy with unsaved edits is kept as it is.
func (s *NotebookService) OpenNotebookFromWorkspace(profile, remotePath string) (NotebookTab, error) {
	remotePath, err := wsfiles.CleanNotebookPath(remotePath)
	if err != nil {
		return NotebookTab{}, err
	}
	m := s.mirror(profile)
	if l, ok, err := m.Get(remotePath); err == nil && ok {
		if local, err := m.LocalPathKind(remotePath, l.Kind); err == nil {
			if content, err := queries.ReadExt(local, queries.Notebook); err == nil && wsfiles.Hash(content) != l.Hash {
				l.Opened = time.Now().UnixMilli()
				_ = m.Put(l)
				tab, err := s.OpenNotebook(local)
				if err != nil {
					return NotebookTab{}, err
				}
				tab.Remote = &RemoteFile{Path: remotePath, ModifiedAt: l.ModifiedAt, Unsaved: true, Kind: l.Kind}
				return tab, nil
			}
		}
	}
	return s.fetch(profile, remotePath)
}

// ReloadNotebookFromWorkspace replaces a local copy with the workspace
// version, discarding local edits.
func (s *NotebookService) ReloadNotebookFromWorkspace(profile, localPath string) (NotebookTab, error) {
	l, ok, err := s.mirror(profile).Lookup(localPath)
	if err != nil {
		return NotebookTab{}, err
	}
	if !ok {
		return NotebookTab{}, errors.New("this file is not linked to a workspace notebook or file")
	}
	return s.fetch(profile, l.RemotePath)
}

func (s *NotebookService) fetch(profile, remotePath string) (NotebookTab, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return NotebookTab{}, remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	content, st, kind, err := downloadNotebook(ctx, c, remotePath)
	if err != nil {
		return NotebookTab{}, err
	}
	return s.storeCopy(profile, remotePath, content, st.ModifiedAt, kind)
}
