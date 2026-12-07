package main

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/databricks/databricks-sdk-go/service/workspace"

	"dbx-desktop/internal/gitcli"
)

// GitFolderSyncResult reports or updates a Databricks Git Folder against the
// project's local Git branch.
type GitFolderSyncResult struct {
	Found           bool   `json:"found"`
	RepoID          int64  `json:"repoId"`
	WorkspacePath   string `json:"workspacePath"`
	WorkspaceBranch string `json:"workspaceBranch"`
	LocalBranch     string `json:"localBranch"`
	HeadCommitID    string `json:"headCommitId"`
	Drifted         bool   `json:"drifted"`
	Updated         bool   `json:"updated"`
	Message         string `json:"message,omitempty"`
}

// GitService exposes local Git, GitHub Enterprise PR/Actions, and Databricks
// Git Folder synchronization for registered projects.
type GitService struct {
	ws       *WorkspaceService
	projects *ProjectService
}

// NewGitService creates a GitService wired to projects and workspaces.
func NewGitService(ws *WorkspaceService, projects *ProjectService) *GitService {
	return &GitService{ws: ws, projects: projects}
}

func (s *GitService) projectDir(projectID string) (string, error) {
	entry, err := s.projects.findEntry(projectID)
	if err != nil {
		return "", err
	}
	return entry.Path, nil
}

// ToolStatus reports local git and gh CLI availability and auth state for the
// project's remote host (github.com or GitHub Enterprise).
func (s *GitService) ToolStatus(projectID string) (gitcli.ToolStatus, error) {
	host := ""
	if projectID != "" {
		if dir, err := s.projectDir(projectID); err == nil {
			if st, err := gitcli.Status(context.Background(), dir); err == nil && st.Remote.Host != "" {
				host = st.Remote.Host
			}
		}
	}
	return gitcli.DetectTools(context.Background(), host), nil
}

// Status returns the Git repository status for a project.
func (s *GitService) Status(projectID string) (gitcli.RepoStatus, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return gitcli.RepoStatus{}, err
	}
	return gitcli.Status(context.Background(), dir)
}

// InitRepo initializes Git inside a project directory.
func (s *GitService) InitRepo(projectID, defaultBranch string) (gitcli.RepoStatus, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return gitcli.RepoStatus{}, err
	}
	if err := gitcli.InitRepo(context.Background(), dir, defaultBranch); err != nil {
		return gitcli.RepoStatus{}, err
	}
	return gitcli.Status(context.Background(), dir)
}

// Diff returns the unified diff for one file (or all files when relPath is empty).
func (s *GitService) Diff(projectID, relPath string, staged bool) (string, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return "", err
	}
	return gitcli.Diff(context.Background(), dir, relPath, staged)
}

// Stage stages selected files (or all changes when paths is empty).
func (s *GitService) Stage(projectID string, paths []string) (gitcli.RepoStatus, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return gitcli.RepoStatus{}, err
	}
	if err := gitcli.Stage(context.Background(), dir, paths); err != nil {
		return gitcli.RepoStatus{}, err
	}
	return gitcli.Status(context.Background(), dir)
}

// Unstage unstages selected files (or all staged files when paths is empty).
func (s *GitService) Unstage(projectID string, paths []string) (gitcli.RepoStatus, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return gitcli.RepoStatus{}, err
	}
	if err := gitcli.Unstage(context.Background(), dir, paths); err != nil {
		return gitcli.RepoStatus{}, err
	}
	return gitcli.Status(context.Background(), dir)
}

// Commit commits currently staged changes.
func (s *GitService) Commit(projectID, message string) (string, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return "", err
	}
	return gitcli.Commit(context.Background(), dir, message)
}

// Branches returns all local branches for a project.
func (s *GitService) Branches(projectID string) ([]gitcli.BranchInfo, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return nil, err
	}
	return gitcli.ListBranches(context.Background(), dir)
}

// CheckoutBranch switches to an existing branch or creates a new branch.
func (s *GitService) CheckoutBranch(projectID, name string, create bool) (gitcli.RepoStatus, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return gitcli.RepoStatus{}, err
	}
	if err := gitcli.CheckoutBranch(context.Background(), dir, name, create); err != nil {
		return gitcli.RepoStatus{}, err
	}
	return gitcli.Status(context.Background(), dir)
}

// Pull runs `git pull --ff-only`.
func (s *GitService) Pull(projectID string) (string, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return "", err
	}
	return gitcli.Pull(context.Background(), dir)
}

// Push pushes the current branch to its remote.
func (s *GitService) Push(projectID string, setUpstream bool) (string, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return "", err
	}
	st, err := gitcli.Status(context.Background(), dir)
	if err != nil {
		return "", err
	}
	if !st.IsRepo {
		return "", errors.New("not a git repository")
	}
	if st.Upstream == "" {
		setUpstream = true
	}
	return gitcli.Push(context.Background(), dir, st.Branch, setUpstream)
}

// ListPRs lists open pull requests on GitHub or GitHub Enterprise.
func (s *GitService) ListPRs(projectID string) ([]gitcli.PRSummary, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return nil, err
	}
	st, err := gitcli.Status(context.Background(), dir)
	if err != nil || !st.IsRepo {
		return []gitcli.PRSummary{}, nil
	}
	return gitcli.ListPRs(context.Background(), dir, st.Remote)
}

// CreatePR creates a pull request via gh CLI or returns a browser compare URL.
func (s *GitService) CreatePR(projectID string, req gitcli.CreatePRRequest) (gitcli.CreatePRResult, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return gitcli.CreatePRResult{}, err
	}
	st, err := gitcli.Status(context.Background(), dir)
	if err != nil {
		return gitcli.CreatePRResult{}, err
	}
	if !st.IsRepo {
		return gitcli.CreatePRResult{}, errors.New("not a git repository")
	}
	if req.Head == "" {
		req.Head = st.Branch
	}
	return gitcli.CreatePR(context.Background(), dir, st.Remote, req)
}

// ListWorkflowRuns fetches recent GitHub Actions runs (including environment
// stage-gate waits) for the project's repository.
func (s *GitService) ListWorkflowRuns(projectID string) ([]gitcli.WorkflowRun, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return nil, err
	}
	st, err := gitcli.Status(context.Background(), dir)
	if err != nil || !st.IsRepo {
		return []gitcli.WorkflowRun{}, nil
	}
	return gitcli.ListWorkflowRuns(context.Background(), dir, st.Remote)
}

// TriggerWorkflow manually dispatches a GitHub Actions workflow run for a stage.
func (s *GitService) TriggerWorkflow(projectID, workflowFile, ref, target string) (string, error) {
	dir, err := s.projectDir(projectID)
	if err != nil {
		return "", err
	}
	st, err := gitcli.Status(context.Background(), dir)
	if err != nil {
		return "", err
	}
	if !st.IsRepo {
		return "", errors.New("not a git repository")
	}
	return gitcli.TriggerWorkflow(context.Background(), dir, st.Remote, workflowFile, ref, target)
}

// InspectOrSyncGitFolder checks a stage's configured Databricks Git Folder and
// optionally updates it to match the local pushed branch.
func (s *GitService) InspectOrSyncGitFolder(projectID, stageName string, pullUpdate bool) (GitFolderSyncResult, error) {
	detail, err := s.projects.LoadProject(projectID)
	if err != nil {
		return GitFolderSyncResult{}, err
	}
	st, ok := findStage(detail.Pipeline, stageName)
	if !ok {
		return GitFolderSyncResult{}, fmt.Errorf("stage %q not found", stageName)
	}
	folderPath := strings.TrimSpace(st.GitFolderPath)
	if folderPath == "" {
		return GitFolderSyncResult{Message: "No Databricks Git Folder path is configured for this stage."}, nil
	}
	profile := detail.StageProfiles[st.Name]
	if profile == "" {
		return GitFolderSyncResult{}, fmt.Errorf("no workspace profile bound to stage %q", st.Label)
	}
	if pullUpdate {
		if err := s.projects.checkWriteAllowed(profile, "update Git Folder"); err != nil {
			return GitFolderSyncResult{}, err
		}
	}

	gitSt, _ := gitcli.Status(context.Background(), detail.Entry.Path)
	clients, err := s.ws.pool.get(profile)
	if err != nil {
		return GitFolderSyncResult{}, err
	}

	ctx := context.Background()
	iter := clients.repos.List(ctx, workspace.ListReposRequest{PathPrefix: folderPath})
	var matched *workspace.RepoInfo
	for iter.HasNext(ctx) {
		r, err := iter.Next(ctx)
		if err != nil {
			return GitFolderSyncResult{}, err
		}
		if strings.EqualFold(strings.TrimRight(r.Path, "/"), strings.TrimRight(folderPath, "/")) {
			matched = &r
			break
		}
	}
	if matched == nil {
		return GitFolderSyncResult{
			Found:         false,
			WorkspacePath: folderPath,
			LocalBranch:   gitSt.Branch,
			Message:       fmt.Sprintf("No Databricks Git Folder found at %s", folderPath),
		}, nil
	}

	res := GitFolderSyncResult{
		Found:           true,
		RepoID:          matched.Id,
		WorkspacePath:   matched.Path,
		WorkspaceBranch: matched.Branch,
		LocalBranch:     gitSt.Branch,
		HeadCommitID:    matched.HeadCommitId,
		Drifted:         gitSt.Branch != "" && matched.Branch != gitSt.Branch,
	}

	if pullUpdate && gitSt.Branch != "" && !gitSt.Detached {
		err := clients.repos.Update(ctx, workspace.UpdateRepoRequest{
			RepoId: matched.Id,
			Branch: gitSt.Branch,
		})
		if err != nil {
			return res, err
		}
		res.WorkspaceBranch = gitSt.Branch
		res.Drifted = false
		res.Updated = true
		res.Message = fmt.Sprintf("Updated Databricks Git Folder to branch %s", gitSt.Branch)
	}
	return res, nil
}
