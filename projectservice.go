package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"dbx-desktop/internal/bundles"
	"dbx-desktop/internal/gitcli"
	"dbx-desktop/internal/projects"
	"dbx-desktop/internal/settings"
)

// ProjectSummary is a lightweight row shown in the project switcher.
type ProjectSummary struct {
	ID            string            `json:"id"`
	Name          string            `json:"name"`
	Path          string            `json:"path"`
	Exists        bool              `json:"exists"`
	HasBundle     bool              `json:"hasBundle"`
	HasWorkflow   bool              `json:"hasWorkflow"`
	ActiveStage   string            `json:"activeStage"`
	StageCount    int               `json:"stageCount"`
	StageProfiles map[string]string `json:"stageProfiles"`
	GitBranch     string            `json:"gitBranch,omitempty"`
	GitClean      bool              `json:"gitClean"`
	IsGitRepo     bool              `json:"isGitRepo"`
	LastOpenedAt  int64             `json:"lastOpenedAt"`
}

// ProjectDetail is the full state for one opened local project.
type ProjectDetail struct {
	Entry         settings.ProjectEntry      `json:"entry"`
	Exists        bool                       `json:"exists"`
	Files         []projects.FileNode        `json:"files"`
	Bundle        projects.BundleManifest    `json:"bundle"`
	Pipeline      projects.PipelineConfig    `json:"pipeline"`
	Resources     projects.ResourceInventory `json:"resources"`
	HasWorkflow   bool                       `json:"hasWorkflow"`
	StageProfiles map[string]string          `json:"stageProfiles"`
}

// ProjectFileContent holds one file's text and classification.
type ProjectFileContent struct {
	RelPath string `json:"relPath"`
	AbsPath string `json:"absPath"`
	Name    string `json:"name"`
	Kind    string `json:"kind"`
	Content string `json:"content"`
}

// GraduateResult is returned after promoting a scratchpad file into a project.
type GraduateResult struct {
	Project     ProjectDetail `json:"project"`
	FileRelPath string        `json:"fileRelPath"`
}

// PromotionPRResult summarizes a stage-gated promotion handoff to GitHub / GHE.
type PromotionPRResult struct {
	Stage      string                   `json:"stage"`
	Branch     string                   `json:"branch"`
	BaseBranch string                   `json:"baseBranch"`
	Validation bundles.ValidationResult `json:"validation"`
	Plan       *bundles.PlanResult      `json:"plan,omitempty"`
	PR         gitcli.CreatePRResult    `json:"pr"`
	Pushed     bool                     `json:"pushed"`
	PushNote   string                   `json:"pushNote,omitempty"`
}

// ProjectService exposes local Databricks project management, DABs operations,
// Lakeflow Job/Pipeline authoring, and enterprise stage-gated promotion.
type ProjectService struct {
	ws   *WorkspaceService
	emit func(bundles.StreamEvent)

	mu       sync.Mutex
	running  map[string]context.CancelFunc
	checksMu sync.Mutex
	reviews  map[string]projectReview
}

// NewProjectService creates a ProjectService sharing the workspace service.
func NewProjectService(ws *WorkspaceService) *ProjectService {
	return &ProjectService{
		ws:      ws,
		running: map[string]context.CancelFunc{},
	}
}

func (s *ProjectService) emitBundleEvent(ev bundles.StreamEvent) {
	if s.emit != nil {
		s.emit(ev)
		return
	}
	if app := application.Get(); app != nil {
		app.Event.Emit("bundle-event", ev)
	}
}

// DefaultProjectsDir returns a sensible default parent folder for new projects.
func (s *ProjectService) DefaultProjectsDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, "Documents", "dbx-projects")
}

// PickFolder opens the native OS directory picker.
func (s *ProjectService) PickFolder(title string) (string, error) {
	app := application.Get()
	if app == nil {
		return "", errors.New("folder dialog is not available")
	}
	if title == "" {
		title = "Choose project folder"
	}
	return app.Dialog.OpenFile().
		SetTitle(title).
		CanChooseDirectories(true).
		CanChooseFiles(false).
		CanCreateDirectories(true).
		PromptForSingleSelection()
}

// ListProjects returns all registered local projects with lightweight status.
func (s *ProjectService) ListProjects() ([]ProjectSummary, error) {
	prefs, err := s.ws.store.Projects()
	if err != nil {
		return nil, err
	}
	n := len(prefs.Projects)
	out := make([]ProjectSummary, n)
	if n == 0 {
		return out, nil
	}
	workers := min(6, n)
	ch := make(chan int, n)
	for i := range n {
		ch <- i
	}
	close(ch)
	var wg sync.WaitGroup
	wg.Add(workers)
	for range workers {
		go func() {
			defer wg.Done()
			for idx := range ch {
				p := prefs.Projects[idx]
				st, err := os.Stat(p.Path)
				exists := err == nil && st.IsDir()
				sum := ProjectSummary{
					ID:            p.ID,
					Name:          p.Name,
					Path:          p.Path,
					Exists:        exists,
					ActiveStage:   p.ActiveStage,
					StageProfiles: cloneMap(p.StageProfiles),
					LastOpenedAt:  p.LastOpenedAt,
				}
				if exists {
					bundle, _ := projects.LoadBundle(p.Path)
					sum.HasBundle = bundle.Exists
					pipe, _ := projects.LoadPipeline(p.Path, bundle)
					sum.StageCount = len(pipe.Stages)
					if sum.ActiveStage == "" && len(pipe.Stages) > 0 {
						sum.ActiveStage = pipe.Stages[0].Name
					}
					_, wfErr := os.Stat(filepath.Join(p.Path, filepath.FromSlash(projects.WorkflowRelPath)))
					sum.HasWorkflow = wfErr == nil
					if gs, err := gitcli.QuickStatus(context.Background(), p.Path); err == nil && gs.IsRepo {
						sum.IsGitRepo = true
						sum.GitBranch = gs.Branch
						sum.GitClean = gs.Clean
					}
				}
				out[idx] = sum
			}
		}()
	}
	wg.Wait()
	return out, nil
}

// ActiveProjectID returns the last selected project ID.
func (s *ProjectService) ActiveProjectID() (string, error) {
	prefs, err := s.ws.store.Projects()
	if err != nil {
		return "", err
	}
	return prefs.ActiveProjectID, nil
}

// SetActiveProject remembers the active project ID.
func (s *ProjectService) SetActiveProject(id string) error {
	prefs, err := s.ws.store.Projects()
	if err != nil {
		return err
	}
	prefs.ActiveProjectID = id
	for i := range prefs.Projects {
		if prefs.Projects[i].ID == id {
			prefs.Projects[i].LastOpenedAt = time.Now().UnixMilli()
		}
	}
	return s.ws.store.SetProjects(prefs)
}

// OpenExistingProject registers an existing local directory as a project.
func (s *ProjectService) OpenExistingProject(dir string) (ProjectDetail, error) {
	abs, err := filepath.Abs(strings.TrimSpace(dir))
	if err != nil {
		return ProjectDetail{}, err
	}
	st, err := os.Stat(abs)
	if err != nil || !st.IsDir() {
		return ProjectDetail{}, errors.New("selected path is not an existing directory")
	}

	prefs, err := s.ws.store.Projects()
	if err != nil {
		return ProjectDetail{}, err
	}
	for i := range prefs.Projects {
		if sameProjectPath(prefs.Projects[i].Path, abs) {
			prefs.ActiveProjectID = prefs.Projects[i].ID
			prefs.Projects[i].LastOpenedAt = time.Now().UnixMilli()
			if err := s.ws.store.SetProjects(prefs); err != nil {
				return ProjectDetail{}, err
			}
			return s.LoadProject(prefs.Projects[i].ID)
		}
	}

	bundle, _ := projects.LoadBundle(abs)
	pipe, _ := projects.LoadPipeline(abs, bundle)
	name := bundle.Name
	if name == "" {
		name = filepath.Base(abs)
	}
	activeStage := ""
	if len(pipe.Stages) > 0 {
		activeStage = pipe.Stages[0].Name
	}
	entry := settings.ProjectEntry{
		ID:            newID(),
		Name:          name,
		Path:          abs,
		ActiveStage:   activeStage,
		StageProfiles: s.autoBindProfiles(pipe, nil),
		LastOpenedAt:  time.Now().UnixMilli(),
	}
	prefs.Projects = append(prefs.Projects, entry)
	prefs.ActiveProjectID = entry.ID
	if err := s.ws.store.SetProjects(prefs); err != nil {
		return ProjectDetail{}, err
	}
	return s.LoadProject(entry.ID)
}

// CreateProject scaffolds a new Databricks Asset Bundle project and registers it.
func (s *ProjectService) CreateProject(req projects.ScaffoldRequest) (ProjectDetail, error) {
	if strings.TrimSpace(req.ParentDir) == "" {
		req.ParentDir = s.DefaultProjectsDir()
	}
	root, err := projects.ScaffoldProject(req)
	if err != nil {
		return ProjectDetail{}, err
	}
	if req.InitGit {
		_ = gitcli.InitRepo(context.Background(), root, req.DefaultBranch)
	}
	return s.OpenExistingProject(root)
}

// GraduateScratchFile copies an existing scratchpad SQL or Notebook file into a
// new or existing local project.
func (s *ProjectService) GraduateScratchFile(req projects.GraduateRequest) (GraduateResult, error) {
	if req.CreateNew && strings.TrimSpace(req.ProjectDir) == "" {
		req.ProjectDir = s.DefaultProjectsDir()
	}
	root, rel, err := projects.GraduateFile(req)
	if err != nil {
		return GraduateResult{}, err
	}
	if req.CreateNew && req.InitGit {
		_ = gitcli.InitRepo(context.Background(), root, "main")
	}
	detail, err := s.OpenExistingProject(root)
	if err != nil {
		return GraduateResult{}, err
	}
	return GraduateResult{Project: detail, FileRelPath: rel}, nil
}

// RemoveProject unregisters a project from settings.json without deleting files.
func (s *ProjectService) RemoveProject(id string) error {
	prefs, err := s.ws.store.Projects()
	if err != nil {
		return err
	}
	next := make([]settings.ProjectEntry, 0, len(prefs.Projects))
	for _, p := range prefs.Projects {
		if p.ID != id {
			next = append(next, p)
		}
	}
	prefs.Projects = next
	if prefs.ActiveProjectID == id {
		if len(next) > 0 {
			prefs.ActiveProjectID = next[0].ID
		} else {
			prefs.ActiveProjectID = ""
		}
	}
	return s.ws.store.SetProjects(prefs)
}

// loadProjectConfig loads entry, bundle, pipeline, and stage profile bindings
// without walking the project file tree or scanning all resource definitions.
func (s *ProjectService) loadProjectConfig(id string) (ProjectDetail, error) {
	entry, err := s.findEntry(id)
	if err != nil {
		return ProjectDetail{}, err
	}
	st, statErr := os.Stat(entry.Path)
	exists := statErr == nil && st.IsDir()
	if !exists {
		return ProjectDetail{
			Entry:         entry,
			Exists:        false,
			Files:         []projects.FileNode{},
			StageProfiles: cloneMap(entry.StageProfiles),
		}, nil
	}
	bundle, _ := projects.LoadBundle(entry.Path)
	pipe, err := projects.LoadPipeline(entry.Path, bundle)
	if err != nil {
		return ProjectDetail{}, err
	}
	_, wfErr := os.Stat(filepath.Join(entry.Path, filepath.FromSlash(projects.WorkflowRelPath)))
	bindings := s.autoBindProfiles(pipe, entry.StageProfiles)
	if entry.ActiveStage == "" && len(pipe.Stages) > 0 {
		entry.ActiveStage = pipe.Stages[0].Name
	}
	return ProjectDetail{
		Entry:         entry,
		Exists:        true,
		Bundle:        bundle,
		Pipeline:      pipe,
		HasWorkflow:   wfErr == nil,
		StageProfiles: bindings,
	}, nil
}

// LoadProject loads the full file tree, bundle manifest, pipeline config,
// Lakeflow Jobs/Pipelines inventory, and resolved stage profile bindings.
func (s *ProjectService) LoadProject(id string) (ProjectDetail, error) {
	entry, err := s.findEntry(id)
	if err != nil {
		return ProjectDetail{}, err
	}
	st, statErr := os.Stat(entry.Path)
	exists := statErr == nil && st.IsDir()
	if !exists {
		return ProjectDetail{
			Entry:         entry,
			Exists:        false,
			Files:         []projects.FileNode{},
			StageProfiles: cloneMap(entry.StageProfiles),
		}, nil
	}

	var (
		files     []projects.FileNode
		filesErr  error
		inv       projects.ResourceInventory
		invErr    error
		bundle    projects.BundleManifest
		pipe      projects.PipelineConfig
		pipeErr   error
		bindings  map[string]string
		hasWf     bool
		wg        sync.WaitGroup
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		files, filesErr = projects.ScanTree(entry.Path)
	}()
	go func() {
		defer wg.Done()
		inv, invErr = projects.ListResources(entry.Path)
	}()
	go func() {
		defer wg.Done()
		bundle, _ = projects.LoadBundle(entry.Path)
		pipe, pipeErr = projects.LoadPipeline(entry.Path, bundle)
		if pipeErr == nil {
			bindings = s.autoBindProfiles(pipe, entry.StageProfiles)
		}
		_, wfErr := os.Stat(filepath.Join(entry.Path, filepath.FromSlash(projects.WorkflowRelPath)))
		hasWf = wfErr == nil
	}()
	wg.Wait()

	if filesErr != nil {
		return ProjectDetail{}, filesErr
	}
	if pipeErr != nil {
		return ProjectDetail{}, pipeErr
	}
	if invErr != nil {
		return ProjectDetail{}, invErr
	}

	if entry.ActiveStage == "" && len(pipe.Stages) > 0 {
		entry.ActiveStage = pipe.Stages[0].Name
	}

	return ProjectDetail{
		Entry:         entry,
		Exists:        true,
		Files:         files,
		Bundle:        bundle,
		Pipeline:      pipe,
		Resources:     inv,
		HasWorkflow:   hasWf,
		StageProfiles: bindings,
	}, nil
}

// ReadFile reads one file inside the project directory.
func (s *ProjectService) ReadFile(projectID, relPath string) (ProjectFileContent, error) {
	entry, err := s.findEntry(projectID)
	if err != nil {
		return ProjectFileContent{}, err
	}
	abs, err := projects.SafeJoin(entry.Path, relPath)
	if err != nil {
		return ProjectFileContent{}, err
	}
	b, err := os.ReadFile(abs)
	if err != nil {
		return ProjectFileContent{}, err
	}
	rel, _ := filepath.Rel(entry.Path, abs)
	return ProjectFileContent{
		RelPath: filepath.ToSlash(rel),
		AbsPath: abs,
		Name:    filepath.Base(abs),
		Kind:    detectKindFromPathAndContent(filepath.ToSlash(rel), string(b)),
		Content: string(b),
	}, nil
}

// WriteFile writes content to a file inside the project directory.
func (s *ProjectService) WriteFile(projectID, relPath, content string) error {
	entry, err := s.findEntry(projectID)
	if err != nil {
		return err
	}
	abs, err := projects.SafeJoin(entry.Path, relPath)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return err
	}
	return os.WriteFile(abs, []byte(content), 0o644)
}

// CreateFile creates a new SQL, notebook, Python, or YAML file inside the project.
func (s *ProjectService) CreateFile(projectID, relPath, kind string) (ProjectFileContent, error) {
	entry, err := s.findEntry(projectID)
	if err != nil {
		return ProjectFileContent{}, err
	}
	relPath = strings.TrimSpace(relPath)
	if relPath == "" {
		return ProjectFileContent{}, errors.New("file path is required")
	}
	abs, err := projects.SafeJoin(entry.Path, relPath)
	if err != nil {
		return ProjectFileContent{}, err
	}
	if _, err := os.Stat(abs); err == nil {
		return ProjectFileContent{}, fmt.Errorf("file %s already exists", relPath)
	}
	var starter string
	switch kind {
	case "notebook":
		starter = "# Databricks notebook source\n# COMMAND ----------\n\nprint(\"Hello from " + filepath.Base(abs) + "\")\n"
	case "sql":
		starter = "-- ${bundle.target}: ${var.catalog}.${var.schema}\nSELECT current_catalog(), current_schema();\n"
	case "python":
		starter = "\"\"\"Module " + filepath.Base(abs) + ".\"\"\"\n\n"
	default:
		starter = ""
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return ProjectFileContent{}, err
	}
	if err := os.WriteFile(abs, []byte(starter), 0o644); err != nil {
		return ProjectFileContent{}, err
	}
	return s.ReadFile(projectID, relPath)
}

// DeleteFile removes a single file inside the project directory.
func (s *ProjectService) DeleteFile(projectID, relPath string) error {
	entry, err := s.findEntry(projectID)
	if err != nil {
		return err
	}
	abs, err := projects.SafeJoin(entry.Path, relPath)
	if err != nil {
		return err
	}
	if sameProjectPath(abs, entry.Path) {
		return errors.New("cannot delete project root")
	}
	return os.Remove(abs)
}

// SavePipelineConfig writes .dbx-desktop/pipeline.json and optionally syncs databricks.yml.
func (s *ProjectService) SavePipelineConfig(projectID string, cfg projects.PipelineConfig, syncBundle bool) (ProjectDetail, error) {
	entry, err := s.findEntry(projectID)
	if err != nil {
		return ProjectDetail{}, err
	}
	if err := projects.SavePipeline(entry.Path, cfg); err != nil {
		return ProjectDetail{}, err
	}
	if syncBundle {
		if err := projects.SyncBundleFromPipeline(entry.Path, entry.Name, cfg); err != nil {
			return ProjectDetail{}, err
		}
	}
	return s.LoadProject(projectID)
}

// BindStageProfile maps one pipeline stage to a local ~/.databrickscfg profile.
func (s *ProjectService) BindStageProfile(projectID, stageName, profile string) error {
	prefs, err := s.ws.store.Projects()
	if err != nil {
		return err
	}
	for i := range prefs.Projects {
		if prefs.Projects[i].ID == projectID {
			if prefs.Projects[i].StageProfiles == nil {
				prefs.Projects[i].StageProfiles = map[string]string{}
			}
			if strings.TrimSpace(profile) == "" {
				delete(prefs.Projects[i].StageProfiles, stageName)
			} else {
				prefs.Projects[i].StageProfiles[stageName] = profile
			}
			return s.ws.store.SetProjects(prefs)
		}
	}
	return errors.New("project not found")
}

// SetActiveStage records the developer's active local IDE stage for a project.
func (s *ProjectService) SetActiveStage(projectID, stageName string) error {
	prefs, err := s.ws.store.Projects()
	if err != nil {
		return err
	}
	for i := range prefs.Projects {
		if prefs.Projects[i].ID == projectID {
			prefs.Projects[i].ActiveStage = stageName
			return s.ws.store.SetProjects(prefs)
		}
	}
	return errors.New("project not found")
}

// SaveJob writes a Lakeflow Job definition into standard DABs YAML.
func (s *ProjectService) SaveJob(projectID string, job projects.JobResource) (ProjectDetail, error) {
	entry, err := s.findEntry(projectID)
	if err != nil {
		return ProjectDetail{}, err
	}
	if err := projects.SaveJob(entry.Path, job); err != nil {
		return ProjectDetail{}, err
	}
	return s.LoadProject(projectID)
}

// SavePipelineResource writes a Lakeflow Pipeline definition into standard DABs YAML.
func (s *ProjectService) SavePipelineResource(projectID string, pipe projects.PipelineResource) (ProjectDetail, error) {
	entry, err := s.findEntry(projectID)
	if err != nil {
		return ProjectDetail{}, err
	}
	if err := projects.SavePipelineResource(entry.Path, pipe); err != nil {
		return ProjectDetail{}, err
	}
	return s.LoadProject(projectID)
}

// ResolveStageVars substitutes ${var.*} and ${bundle.target} for local IDE runs.
func (s *ProjectService) ResolveStageVars(projectID, stageName, text string) (projects.ResolvedText, error) {
	detail, err := s.loadProjectConfig(projectID)
	if err != nil {
		return projects.ResolvedText{}, err
	}
	st, ok := findStage(detail.Pipeline, stageName)
	if !ok {
		return projects.ResolvedText{Text: text, Substitutions: []projects.Substitution{}, Unresolved: []string{}}, nil
	}
	return projects.SubstituteVars(text, st, detail.Bundle.Variables), nil
}

// GenerateWorkflowPreview renders the GitHub Actions workflow YAML without writing it.
func (s *ProjectService) GenerateWorkflowPreview(projectID string, cfg projects.PipelineConfig) (string, error) {
	entry, err := s.findEntry(projectID)
	if err != nil {
		return "", err
	}
	return projects.GenerateGitHubActions(entry.Name, cfg), nil
}

// WriteWorkflowFile generates and writes .github/workflows/databricks-deploy.yml.
func (s *ProjectService) WriteWorkflowFile(projectID string, cfg projects.PipelineConfig) (string, error) {
	entry, err := s.findEntry(projectID)
	if err != nil {
		return "", err
	}
	if err := projects.SavePipeline(entry.Path, cfg); err != nil {
		return "", err
	}
	yamlText := projects.GenerateGitHubActions(entry.Name, cfg)
	wfAbs, err := projects.SafeJoin(entry.Path, projects.WorkflowRelPath)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(wfAbs), 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(wfAbs, []byte(yamlText), 0o644); err != nil {
		return "", err
	}
	return projects.WorkflowRelPath, nil
}

// ValidateStage runs `databricks bundle validate` for the chosen stage.
func (s *ProjectService) ValidateStage(projectID, stageName string) (bundles.ValidationResult, error) {
	opts, _, _, err := s.bundleOpts(projectID, stageName, "")
	if err != nil {
		return bundles.ValidationResult{}, err
	}
	return bundles.Validate(context.Background(), opts), nil
}

// PlanStage runs `databricks bundle plan` for the chosen stage.
func (s *ProjectService) PlanStage(projectID, stageName string) (bundles.PlanResult, error) {
	opts, _, _, err := s.bundleOpts(projectID, stageName, "")
	if err != nil {
		return bundles.PlanResult{}, err
	}
	return bundles.Plan(context.Background(), opts), nil
}

// DeployStage runs `databricks bundle deploy`, strictly enforcing stage-gate
// delivery policies and workspace read-only guardrails.
func (s *ProjectService) DeployStage(projectID, stageName, runID string) (bundles.RunResult, error) {
	if runID == "" {
		runID = newID()
	}
	opts, st, profile, err := s.bundleOpts(projectID, stageName, runID)
	if err != nil {
		return bundles.RunResult{}, err
	}
	if st.Delivery == projects.DeliveryPRGated {
		return bundles.RunResult{}, fmt.Errorf("stage %q is PR/GitHub Actions gated — use Promote via PR instead of direct deploy", st.Label)
	}
	if err := s.checkWriteAllowed(profile, "deploy"); err != nil {
		return bundles.RunResult{}, err
	}

	ctx, cancel := s.registerRun(runID)
	defer s.finishRun(runID, cancel)
	return s.deployWithEvidence(ctx, opts, st)
}

// RunResource runs one Lakeflow Job or Pipeline resource via `databricks bundle run`.
func (s *ProjectService) RunResource(projectID, stageName, resourceKey, runID string) (bundles.RunResult, error) {
	if runID == "" {
		runID = newID()
	}
	opts, _, profile, err := s.bundleOpts(projectID, stageName, runID)
	if err != nil {
		return bundles.RunResult{}, err
	}
	if err := s.checkWriteAllowed(profile, "run resource"); err != nil {
		return bundles.RunResult{}, err
	}
	ctx, cancel := s.registerRun(runID)
	defer s.finishRun(runID, cancel)
	return bundles.RunResource(ctx, opts, resourceKey, s.emitBundleEvent), nil
}

// DestroyStage runs `databricks bundle destroy` for non-gated, writable stages.
func (s *ProjectService) DestroyStage(projectID, stageName, runID string) (bundles.RunResult, error) {
	if runID == "" {
		runID = newID()
	}
	opts, st, profile, err := s.bundleOpts(projectID, stageName, runID)
	if err != nil {
		return bundles.RunResult{}, err
	}
	if st.Delivery == projects.DeliveryPRGated {
		return bundles.RunResult{}, fmt.Errorf("stage %q is PR/GitHub Actions gated — direct destroy is disabled", st.Label)
	}
	if err := s.checkWriteAllowed(profile, "destroy"); err != nil {
		return bundles.RunResult{}, err
	}
	ctx, cancel := s.registerRun(runID)
	defer s.finishRun(runID, cancel)
	return bundles.Destroy(ctx, opts, s.emitBundleEvent), nil
}

// CancelBundleRun cancels an active streaming bundle command.
func (s *ProjectService) CancelBundleRun(runID string) {
	s.mu.Lock()
	cancel := s.running[runID]
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// PromoteStageViaPR validates a bundle, optionally attaches a read-only plan
// summary, ensures the branch is pushed, and creates a GitHub / GHE PR for
// enterprise stage-gated approval.
func (s *ProjectService) PromoteStageViaPR(projectID, stageName, branchName, title, notes string, includePlan, draft bool) (PromotionPRResult, error) {
	detail, err := s.loadProjectConfig(projectID)
	if err != nil {
		return PromotionPRResult{}, err
	}
	st, ok := findStage(detail.Pipeline, stageName)
	if !ok {
		return PromotionPRResult{}, fmt.Errorf("stage %q not found", stageName)
	}
	repoStatus, err := gitcli.Status(context.Background(), detail.Entry.Path)
	if err != nil {
		return PromotionPRResult{}, err
	}
	if !repoStatus.IsRepo {
		return PromotionPRResult{}, errors.New("this project is not a Git repository yet — initialize Git first")
	}

	out := PromotionPRResult{
		Stage:      st.Name,
		BaseBranch: detail.Pipeline.DefaultBranch,
		Branch:     repoStatus.Branch,
	}

	// Switch/create promotion branch if requested.
	if targetBranch := strings.TrimSpace(branchName); targetBranch != "" && targetBranch != repoStatus.Branch {
		if err := gitcli.CheckoutBranch(context.Background(), detail.Entry.Path, targetBranch, true); err != nil {
			// If branch already exists, switch to it.
			if err2 := gitcli.CheckoutBranch(context.Background(), detail.Entry.Path, targetBranch, false); err2 != nil {
				return out, fmt.Errorf("switch branch %s: %w", targetBranch, err)
			}
		}
		out.Branch = targetBranch
		repoStatus, _ = gitcli.Status(context.Background(), detail.Entry.Path)
	}

	// Validate bundle against stage (best effort if profile is bound).
	if opts, _, _, optErr := s.bundleOpts(projectID, stageName, ""); optErr == nil {
		out.Validation = bundles.Validate(context.Background(), opts)
		if includePlan {
			p := bundles.Plan(context.Background(), opts)
			out.Plan = &p
		}
	}

	// Push current branch so GHE can open the PR.
	if repoStatus.Remote.URL != "" {
		setUpstream := repoStatus.Upstream == ""
		if pushOut, err := gitcli.Push(context.Background(), detail.Entry.Path, out.Branch, setUpstream); err == nil {
			out.Pushed = true
			out.PushNote = pushOut
		} else {
			out.PushNote = "Push skipped/failed: " + err.Error()
		}
	}

	if strings.TrimSpace(title) == "" {
		title = fmt.Sprintf("Promote %s to %s (%s)", detail.Entry.Name, st.Label, st.Target)
	}
	body := buildPromotionPRBody(detail.Entry.Name, st, out.Validation, out.Plan, notes)

	prRes, err := gitcli.CreatePR(context.Background(), detail.Entry.Path, repoStatus.Remote, gitcli.CreatePRRequest{
		Title: title,
		Body:  body,
		Base:  out.BaseBranch,
		Head:  out.Branch,
		Draft: draft,
	})
	if err != nil {
		return out, err
	}
	out.PR = prRes
	if prRes.Created {
		e := CheckEvent{Stage: st.Name, Target: st.Target, Delivery: st.Delivery, Profile: detail.StageProfiles[st.Name], Name: "@promotion", Status: "remote checks unverified", Required: st.RequiredChecks, Link: prRes.URL}
		e.Digest, _, _ = projects.TestInputs(detail.Entry.Path)
		_ = s.recordCheck(projectID, e)
	}
	return out, nil
}

func buildPromotionPRBody(projectName string, st projects.StageConfig, val bundles.ValidationResult, plan *bundles.PlanResult, notes string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "## Promotion: %s → %s (`%s`)\n\n", projectName, st.Label, st.Target)
	fmt.Fprintf(&b, "- **Delivery Policy:** `%s`\n", st.Delivery)
	fmt.Fprintf(&b, "- **Bundle Mode:** `%s`\n", st.Mode)
	if st.GitHubEnvironment != "" {
		fmt.Fprintf(&b, "- **GitHub Environment Gate:** `%s`\n", st.GitHubEnvironment)
	}
	if st.Catalog != "" || st.Schema != "" {
		fmt.Fprintf(&b, "- **Target Catalog / Schema:** `%s.%s`\n", st.Catalog, st.Schema)
	}
	if strings.TrimSpace(notes) != "" {
		b.WriteString("\n### Release Notes\n\n")
		b.WriteString(strings.TrimSpace(notes))
		b.WriteString("\n")
	}
	if val.RawOutput != "" || len(val.Errors) > 0 {
		status := "Passed"
		if !val.Valid {
			status = "Failed"
		}
		fmt.Fprintf(&b, "\n### Local Bundle Validation: %s\n", status)
		if len(val.Warnings) > 0 {
			for _, w := range val.Warnings {
				fmt.Fprintf(&b, "- Warning: %s\n", w)
			}
		}
		if len(val.Errors) > 0 {
			for _, e := range val.Errors {
				fmt.Fprintf(&b, "- Error: %s\n", e)
			}
		}
	}
	if plan != nil && plan.Valid {
		fmt.Fprintf(&b, "\n### Bundle Plan Summary\n\n%s\n", plan.Summary)
		if len(plan.Changes) > 0 {
			b.WriteString("\n| Action | Resource | Details |\n|---|---|---|\n")
			for _, ch := range plan.Changes {
				fmt.Fprintf(&b, "| `%s` | `%s.%s` | %s |\n", ch.Action, ch.ResourceType, ch.ResourceKey, ch.Summary)
			}
		}
	}
	b.WriteString("\n---\n*Prepared with dbx-desktop*\n")
	return b.String()
}

func (s *ProjectService) bundleOpts(projectID, stageName, runID string) (bundles.Options, projects.StageConfig, string, error) {
	detail, err := s.loadProjectConfig(projectID)
	if err != nil {
		return bundles.Options{}, projects.StageConfig{}, "", err
	}
	if !detail.Exists {
		return bundles.Options{}, projects.StageConfig{}, "", errors.New("project folder does not exist on disk")
	}
	st, ok := findStage(detail.Pipeline, stageName)
	if !ok {
		return bundles.Options{}, projects.StageConfig{}, "", fmt.Errorf("stage %q not found", stageName)
	}
	profile := detail.StageProfiles[st.Name]
	if profile == "" {
		return bundles.Options{}, st, "", fmt.Errorf("no workspace profile is bound to stage %q — bind a profile in the stage bar first", st.Label)
	}
	cli := s.ws.cliInfo(false)
	if !cli.Found || cli.Legacy {
		cli = s.ws.cliInfo(true)
	}
	if !cli.Found || cli.Legacy {
		return bundles.Options{}, st, profile, errors.New("a current Databricks CLI is required for bundle operations")
	}

	vars := map[string]string{}
	if st.Catalog != "" {
		vars["catalog"] = st.Catalog
	}
	if st.Schema != "" {
		vars["schema"] = st.Schema
	}
	if st.WarehouseID != "" {
		vars["warehouse_id"] = st.WarehouseID
	}
	for k, v := range st.Variables {
		vars[k] = v
	}

	target := st.Target
	if target == "" {
		target = st.Name
	}
	return bundles.Options{
		RunID:      runID,
		ProjectID:  projectID,
		ProjectDir: detail.Entry.Path,
		CLIPath:    cli.Path,
		ConfigFile: s.ws.cfgPath,
		Profile:    profile,
		Target:     target,
		Stage:      st.Name,
		Vars:       vars,
	}, st, profile, nil
}

func (s *ProjectService) checkWriteAllowed(profile, action string) error {
	meta, err := s.ws.store.Meta(profile)
	if err != nil {
		return err
	}
	if meta.Security.ReadOnly || meta.Security.Level == "read-only" {
		return fmt.Errorf("workspace %q is configured as read-only — %s is blocked", profile, action)
	}
	return nil
}

func (s *ProjectService) autoBindProfiles(pipe projects.PipelineConfig, existing map[string]string) map[string]string {
	out := cloneMap(existing)
	workspaces, err := s.ws.ListWorkspaces()
	if err != nil {
		return out
	}
	byHost := map[string]string{}
	for _, w := range workspaces {
		if w.Profile.IsAccount {
			continue
		}
		h := normalizeHost(w.Profile.Host)
		if h != "" && byHost[h] == "" {
			byHost[h] = w.Profile.Name
		}
	}
	for _, st := range pipe.Stages {
		if out[st.Name] != "" {
			continue
		}
		if st.Host != "" {
			if matched := byHost[normalizeHost(st.Host)]; matched != "" {
				out[st.Name] = matched
				continue
			}
		}
		// Match by profile name or nickname if exact case-insensitive match exists.
		for _, w := range workspaces {
			if w.Profile.IsAccount {
				continue
			}
			if strings.EqualFold(w.Profile.Name, st.Name) || strings.EqualFold(w.Meta.Nickname, st.Name) {
				out[st.Name] = w.Profile.Name
				break
			}
		}
	}
	return out
}

func (s *ProjectService) findEntry(id string) (settings.ProjectEntry, error) {
	prefs, err := s.ws.store.Projects()
	if err != nil {
		return settings.ProjectEntry{}, err
	}
	for _, p := range prefs.Projects {
		if p.ID == id {
			return p, nil
		}
	}
	return settings.ProjectEntry{}, errors.New("project not found")
}

func (s *ProjectService) registerRun(runID string) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.running[runID] = cancel
	s.mu.Unlock()
	return ctx, cancel
}

func (s *ProjectService) finishRun(runID string, cancel context.CancelFunc) {
	s.mu.Lock()
	delete(s.running, runID)
	s.mu.Unlock()
	cancel()
}

func findStage(cfg projects.PipelineConfig, name string) (projects.StageConfig, bool) {
	for _, st := range cfg.Stages {
		if st.Name == name || st.Target == name {
			return st, true
		}
	}
	return projects.StageConfig{}, false
}

func detectKindFromPathAndContent(relSlash, content string) string {
	lower := strings.ToLower(relSlash)
	base := strings.ToLower(filepath.Base(relSlash))
	if base == "databricks.yml" || base == "databricks.yaml" {
		return "bundle"
	}
	if strings.HasPrefix(lower, ".github/workflows/") {
		return "workflow"
	}
	switch strings.ToLower(filepath.Ext(base)) {
	case ".sql":
		return "sql"
	case ".py":
		first := strings.SplitN(strings.ReplaceAll(strings.TrimPrefix(content, "\ufeff"), "\r\n", "\n"), "\n", 2)[0]
		if strings.TrimSpace(first) == "# Databricks notebook source" {
			return "notebook"
		}
		return "python"
	case ".md":
		return "markdown"
	case ".yml", ".yaml":
		if strings.HasSuffix(base, ".job.yml") || strings.HasSuffix(base, ".job.yaml") {
			return "job"
		}
		if strings.HasSuffix(base, ".pipeline.yml") || strings.HasSuffix(base, ".pipeline.yaml") {
			return "pipeline"
		}
		return "yaml"
	default:
		return "other"
	}
}

func normalizeHost(h string) string {
	h = strings.TrimSpace(strings.ToLower(h))
	h = strings.TrimPrefix(h, "https://")
	h = strings.TrimPrefix(h, "http://")
	return strings.TrimRight(h, "/")
}

func sameProjectPath(a, b string) bool {
	aa, _ := filepath.Abs(a)
	bb, _ := filepath.Abs(b)
	return filepath.Clean(aa) == filepath.Clean(bb)
}

func cloneMap(m map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range m {
		out[k] = v
	}
	return out
}

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
