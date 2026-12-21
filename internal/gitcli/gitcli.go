// Package gitcli wraps local `git` and GitHub CLI (`gh`) commands with full
// GitHub Enterprise Server / Cloud host support and zero credential storage.
package gitcli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ToolStatus reports local availability of git and gh CLIs.
type ToolStatus struct {
	GitFound        bool   `json:"gitFound"`
	GitVersion      string `json:"gitVersion"`
	GHFound         bool   `json:"ghFound"`
	GHVersion       string `json:"ghVersion"`
	GHAuthenticated bool   `json:"ghAuthenticated"`
	GHHost          string `json:"ghHost"`
	GHUser          string `json:"ghUser"`
}

// RemoteInfo describes the parsed Git remote (supporting github.com and GHE).
type RemoteInfo struct {
	Name         string `json:"name"`
	URL          string `json:"url"`
	Host         string `json:"host"`
	Owner        string `json:"owner"`
	Repo         string `json:"repo"`
	IsEnterprise bool   `json:"isEnterprise"`
	WebURL       string `json:"webUrl"`
}

// FileChange is one changed or untracked file from `git status`.
type FileChange struct {
	Path           string `json:"path"`
	OrigPath       string `json:"origPath,omitempty"`
	IndexStatus    string `json:"indexStatus"`
	WorkTreeStatus string `json:"workTreeStatus"`
	Staged         bool   `json:"staged"`
	Untracked      bool   `json:"untracked"`
	StatusLabel    string `json:"statusLabel"`
}

// CommitSummary is a recent commit entry.
type CommitSummary struct {
	Hash         string `json:"hash"`
	ShortHash    string `json:"shortHash"`
	Author       string `json:"author"`
	RelativeDate string `json:"relativeDate"`
	Subject      string `json:"subject"`
}

// RepoStatus is the full Git snapshot for a project folder.
type RepoStatus struct {
	IsRepo        bool            `json:"isRepo"`
	Root          string          `json:"root"`
	Branch        string          `json:"branch"`
	Upstream      string          `json:"upstream"`
	Detached      bool            `json:"detached"`
	Ahead         int             `json:"ahead"`
	Behind        int             `json:"behind"`
	Clean         bool            `json:"clean"`
	Remote        RemoteInfo      `json:"remote"`
	Changes       []FileChange    `json:"changes"`
	RecentCommits []CommitSummary `json:"recentCommits"`
}

// BranchInfo describes one local branch.
type BranchInfo struct {
	Name     string `json:"name"`
	Current  bool   `json:"current"`
	Upstream string `json:"upstream,omitempty"`
}

// PRSummary represents an open Pull Request on GitHub or GitHub Enterprise.
type PRSummary struct {
	Number         int    `json:"number"`
	Title          string `json:"title"`
	State          string `json:"state"`
	URL            string `json:"url"`
	HeadRef        string `json:"headRef"`
	BaseRef        string `json:"baseRef"`
	IsDraft        bool   `json:"isDraft"`
	Author         string `json:"author"`
	ReviewDecision string `json:"reviewDecision,omitempty"`
	UpdatedAt      string `json:"updatedAt,omitempty"`
}

// CreatePRRequest specifies inputs for creating a promotion Pull Request.
type CreatePRRequest struct {
	Title string `json:"title"`
	Body  string `json:"body"`
	Base  string `json:"base"`
	Head  string `json:"head"`
	Draft bool   `json:"draft"`
}

// CreatePRResult returns the created PR URL or a browser compare fallback URL.
type CreatePRResult struct {
	Created     bool   `json:"created"`
	URL         string `json:"url"`
	FallbackURL string `json:"fallbackUrl,omitempty"`
	Message     string `json:"message,omitempty"`
}

// WorkflowRun represents a GitHub Actions workflow run, including stage-gate waits.
type WorkflowRun struct {
	ID              int64  `json:"id"`
	Name            string `json:"name"`
	WorkflowName    string `json:"workflowName"`
	Status          string `json:"status"`     // queued | in_progress | waiting | completed
	Conclusion      string `json:"conclusion"` // success | failure | cancelled | skipped | ""
	Event           string `json:"event"`
	Branch          string `json:"branch"`
	HeadSHA         string `json:"headSha"`
	URL             string `json:"url"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
	WaitingApproval bool   `json:"waitingApproval"`
}

var (
	scpRemoteRe = regexp.MustCompile(`^(?:[^@]+@)?([^:]+):(.+)$`)
	verRe       = regexp.MustCompile(`(\d+\.\d+(?:\.\d+)?)`)
	ghAccountRe = regexp.MustCompile(`account\s+([^\s(]+)`)

	toolPathMu    sync.RWMutex
	cachedGitPath string
	cachedGHPath  string
)

// FindGit locates the git binary, caching the resolved path once found.
func FindGit() string {
	toolPathMu.RLock()
	p := cachedGitPath
	toolPathMu.RUnlock()
	if p != "" && isFile(p) {
		return p
	}
	if p, err := exec.LookPath("git"); err == nil {
		toolPathMu.Lock()
		cachedGitPath = p
		toolPathMu.Unlock()
		return p
	}
	for _, c := range gitCandidates() {
		if isFile(c) {
			toolPathMu.Lock()
			cachedGitPath = c
			toolPathMu.Unlock()
			return c
		}
	}
	return ""
}

// FindGH locates the GitHub CLI binary, caching the resolved path once found.
func FindGH() string {
	toolPathMu.RLock()
	p := cachedGHPath
	toolPathMu.RUnlock()
	if p != "" && isFile(p) {
		return p
	}
	if p, err := exec.LookPath("gh"); err == nil {
		toolPathMu.Lock()
		cachedGHPath = p
		toolPathMu.Unlock()
		return p
	}
	for _, c := range ghCandidates() {
		if isFile(c) {
			toolPathMu.Lock()
			cachedGHPath = c
			toolPathMu.Unlock()
			return c
		}
	}
	return ""
}

func isFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func gitCandidates() []string {
	if runtime.GOOS == "windows" {
		pf := os.Getenv("ProgramFiles")
		return []string{
			filepath.Join(pf, "Git", "cmd", "git.exe"),
			filepath.Join(pf, "Git", "bin", "git.exe"),
		}
	}
	return []string{"/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"}
}

func ghCandidates() []string {
	home, _ := os.UserHomeDir()
	if runtime.GOOS == "windows" {
		pf := os.Getenv("ProgramFiles")
		local := os.Getenv("LOCALAPPDATA")
		return []string{
			filepath.Join(pf, "GitHub CLI", "gh.exe"),
			filepath.Join(local, "Microsoft", "WinGet", "Links", "gh.exe"),
			filepath.Join(home, "scoop", "shims", "gh.exe"),
		}
	}
	return []string{"/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh", filepath.Join(home, ".local", "bin", "gh")}
}

// ParseRemoteURL parses HTTPS or SSH Git remotes for github.com and GHE hosts.
func ParseRemoteURL(name, raw string) RemoteInfo {
	raw = strings.TrimSpace(raw)
	info := RemoteInfo{Name: name, URL: raw}
	if raw == "" {
		return info
	}

	var host, pathPart string
	if strings.Contains(raw, "://") {
		if u, err := url.Parse(raw); err == nil {
			host = strings.ToLower(u.Hostname())
			pathPart = strings.TrimPrefix(u.Path, "/")
		}
	} else if m := scpRemoteRe.FindStringSubmatch(raw); m != nil {
		host = strings.ToLower(strings.TrimSpace(m[1]))
		pathPart = strings.TrimPrefix(strings.TrimSpace(m[2]), "/")
	}

	pathPart = strings.TrimSuffix(pathPart, ".git")
	pathPart = strings.TrimSuffix(pathPart, "/")
	parts := strings.Split(pathPart, "/")
	if len(parts) >= 2 {
		info.Owner = parts[0]
		info.Repo = parts[1]
	}
	info.Host = host
	if host != "" {
		info.IsEnterprise = host != "github.com" && host != "www.github.com"
		if info.Owner != "" && info.Repo != "" {
			info.WebURL = fmt.Sprintf("https://%s/%s/%s", host, info.Owner, info.Repo)
		}
	}
	return info
}

// DetectTools checks git and gh availability and auth status for targetHost.
func DetectTools(ctx context.Context, targetHost string) ToolStatus {
	ts := ToolStatus{GHHost: targetHost}
	gitPath := FindGit()
	ghPath := FindGH()

	var wg sync.WaitGroup
	if gitPath != "" {
		ts.GitFound = true
		wg.Add(1)
		go func() {
			defer wg.Done()
			if out, err := runQuick(ctx, "", gitPath, "--version"); err == nil {
				if m := verRe.FindStringSubmatch(out); m != nil {
					ts.GitVersion = m[1]
				}
			}
		}()
	}
	if ghPath != "" {
		ts.GHFound = true
		host := targetHost
		if host == "" {
			host = "github.com"
		}
		ts.GHHost = host
		wg.Add(2)
		go func() {
			defer wg.Done()
			if out, err := runQuick(ctx, "", ghPath, "--version"); err == nil {
				if m := verRe.FindStringSubmatch(out); m != nil {
					ts.GHVersion = m[1]
				}
			}
		}()
		go func() {
			defer wg.Done()
			if out, err := runQuick(ctx, "", ghPath, "auth", "status", "--hostname", host); err == nil {
				ts.GHAuthenticated = true
				ts.GHUser = extractGHUser(out)
			}
		}()
	}
	wg.Wait()
	return ts
}

func extractGHUser(out string) string {
	if m := ghAccountRe.FindStringSubmatch(out); m != nil {
		return m[1]
	}
	return ""
}

// InitRepo initializes a new Git repository with the requested default branch.
func InitRepo(ctx context.Context, dir, defaultBranch string) error {
	gitPath := FindGit()
	if gitPath == "" {
		return errors.New("git is not installed")
	}
	if defaultBranch == "" {
		defaultBranch = "main"
	}
	if _, err := runGit(ctx, dir, "init", "-b", defaultBranch); err != nil {
		// Fallback for older git versions without -b.
		if _, err2 := runGit(ctx, dir, "init"); err2 != nil {
			return err2
		}
	}
	return nil
}

func parsePorcelainStatus(st *RepoStatus, out string) {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimRight(line, "\r")
		if line == "" {
			continue
		}
		switch {
		case strings.HasPrefix(line, "# branch.head "):
			head := strings.TrimPrefix(line, "# branch.head ")
			if head == "(detached)" {
				st.Detached = true
				st.Branch = "HEAD (detached)"
			} else {
				st.Branch = head
			}
		case strings.HasPrefix(line, "# branch.upstream "):
			st.Upstream = strings.TrimPrefix(line, "# branch.upstream ")
		case strings.HasPrefix(line, "# branch.ab "):
			parts := strings.Fields(strings.TrimPrefix(line, "# branch.ab "))
			if len(parts) == 2 {
				st.Ahead, _ = strconv.Atoi(strings.TrimPrefix(parts[0], "+"))
				st.Behind, _ = strconv.Atoi(strings.TrimPrefix(parts[1], "-"))
			}
		case strings.HasPrefix(line, "1 "), strings.HasPrefix(line, "2 "):
			fc := parseTrackedStatusLine(line)
			if fc.Path != "" {
				st.Changes = append(st.Changes, fc)
			}
		case strings.HasPrefix(line, "? "):
			p := strings.TrimPrefix(line, "? ")
			st.Changes = append(st.Changes, FileChange{
				Path:           p,
				IndexStatus:    "?",
				WorkTreeStatus: "?",
				Staged:         false,
				Untracked:      true,
				StatusLabel:    "Untracked",
			})
		}
	}
	st.Clean = len(st.Changes) == 0
}

// Remote returns whether dir is inside a Git repo and its primary remote (preferring origin).
// Avoids scanning the working tree or reading git log.
func Remote(ctx context.Context, dir string) (RemoteInfo, bool) {
	if FindGit() == "" {
		return RemoteInfo{}, false
	}
	if remoteURL, err := runGit(ctx, dir, "remote", "get-url", "origin"); err == nil && strings.TrimSpace(remoteURL) != "" {
		return ParseRemoteURL("origin", remoteURL), true
	}
	remotesOut, err := runGit(ctx, dir, "remote")
	if err != nil {
		return RemoteInfo{}, false
	}
	if first := strings.Fields(remotesOut); len(first) > 0 {
		if u, err := runGit(ctx, dir, "remote", "get-url", first[0]); err == nil {
			return ParseRemoteURL(first[0], u), true
		}
	}
	return RemoteInfo{}, true
}

// QuickStatus returns IsRepo, Branch, Upstream, Ahead/Behind, Changes, and Clean
// in a single git subprocess (skipping rev-parse, remote, and log).
func QuickStatus(ctx context.Context, dir string) (RepoStatus, error) {
	st := RepoStatus{
		Changes:       []FileChange{},
		RecentCommits: []CommitSummary{},
	}
	if FindGit() == "" {
		return st, nil
	}
	out, err := runGit(ctx, dir, "status", "--porcelain=v2", "--branch", "-uall")
	if err != nil {
		return st, nil
	}
	st.IsRepo = true
	parsePorcelainStatus(&st, out)
	return st, nil
}

// Status returns the complete Git status, remote metadata, and recent commits.
func Status(ctx context.Context, dir string) (RepoStatus, error) {
	st := RepoStatus{
		Changes:       []FileChange{},
		RecentCommits: []CommitSummary{},
	}
	if FindGit() == "" {
		return st, nil
	}
	top, err := runGit(ctx, dir, "rev-parse", "--show-toplevel")
	if err != nil {
		return st, nil
	}
	st.IsRepo = true
	st.Root = strings.TrimSpace(top)

	var (
		statusOut string
		statusErr error
		remoteInf RemoteInfo
		logOut    string
		logErr    error
		wg        sync.WaitGroup
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		statusOut, statusErr = runGit(ctx, dir, "status", "--porcelain=v2", "--branch", "-uall")
	}()
	go func() {
		defer wg.Done()
		remoteInf, _ = Remote(ctx, dir)
	}()
	go func() {
		defer wg.Done()
		logOut, logErr = runGit(ctx, dir, "log", "-n", "12", "--pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%s")
	}()
	wg.Wait()

	if statusErr != nil {
		return st, statusErr
	}
	parsePorcelainStatus(&st, statusOut)
	st.Remote = remoteInf

	// Recent commits (best effort; fresh repos have no commits yet).
	if logErr == nil {
		for _, line := range strings.Split(strings.TrimSpace(logOut), "\n") {
			if line == "" {
				continue
			}
			cols := strings.Split(line, "\x1f")
			if len(cols) == 5 {
				st.RecentCommits = append(st.RecentCommits, CommitSummary{
					Hash:         cols[0],
					ShortHash:    cols[1],
					Author:       cols[2],
					RelativeDate: cols[3],
					Subject:      cols[4],
				})
			}
		}
	}

	return st, nil
}

func parseTrackedStatusLine(line string) FileChange {
	// Format 1: 1 XY sub mH mI mW hH hI path
	// Format 2: 2 XY sub mH mI mW hH hI Xscore path\torigPath
	isRename := strings.HasPrefix(line, "2 ")
	fields := strings.SplitN(line, " ", 10)
	var xy, pathPart, origPath string
	if isRename {
		if len(fields) < 10 {
			return FileChange{}
		}
		xy = fields[1]
		tabParts := strings.SplitN(fields[9], "\t", 2)
		pathPart = tabParts[0]
		if len(tabParts) == 2 {
			origPath = tabParts[1]
		}
	} else {
		fields = strings.SplitN(line, " ", 9)
		if len(fields) < 9 {
			return FileChange{}
		}
		xy = fields[1]
		pathPart = fields[8]
	}
	idx := "."
	wt := "."
	if len(xy) >= 2 {
		idx = string(xy[0])
		wt = string(xy[1])
	}
	return FileChange{
		Path:           pathPart,
		OrigPath:       origPath,
		IndexStatus:    idx,
		WorkTreeStatus: wt,
		Staged:         idx != "." && idx != "?",
		Untracked:      false,
		StatusLabel:    describeXY(idx, wt),
	}
}

func describeXY(idx, wt string) string {
	code := wt
	if code == "." {
		code = idx
	}
	switch code {
	case "A":
		return "Added"
	case "M":
		return "Modified"
	case "D":
		return "Deleted"
	case "R":
		return "Renamed"
	case "C":
		return "Copied"
	case "U":
		return "Conflict"
	default:
		return "Changed"
	}
}

// Diff returns the unified diff for a specific file (or the entire repo if path is empty).
func Diff(ctx context.Context, dir, relPath string, staged bool) (string, error) {
	args := []string{"diff"}
	if staged {
		args = append(args, "--cached")
	}
	if relPath != "" {
		args = append(args, "--", relPath)
	}
	out, err := runGit(ctx, dir, args...)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(out) == "" && relPath != "" && !staged {
		// Untracked file: show its contents formatted as an addition preview.
		abs := filepath.Join(dir, filepath.FromSlash(relPath))
		if b, rerr := os.ReadFile(abs); rerr == nil {
			var sb strings.Builder
			fmt.Fprintf(&sb, "--- /dev/null\n+++ b/%s\n", relPath)
			for _, l := range strings.Split(string(b), "\n") {
				sb.WriteString("+" + l + "\n")
			}
			return sb.String(), nil
		}
	}
	return out, nil
}

// Stage stages one or more relative paths (or all changes when paths is empty).
func Stage(ctx context.Context, dir string, paths []string) error {
	if len(paths) == 0 {
		_, err := runGit(ctx, dir, "add", "-A")
		return err
	}
	args := append([]string{"add", "--"}, paths...)
	_, err := runGit(ctx, dir, args...)
	return err
}

// Unstage removes paths from the Git index without altering working tree files.
func Unstage(ctx context.Context, dir string, paths []string) error {
	if len(paths) == 0 {
		_, err := runGit(ctx, dir, "reset", "HEAD")
		return err
	}
	args := append([]string{"reset", "HEAD", "--"}, paths...)
	_, err := runGit(ctx, dir, args...)
	return err
}

// Commit creates a Git commit with the given message.
func Commit(ctx context.Context, dir, message string) (string, error) {
	msg := strings.TrimSpace(message)
	if msg == "" {
		return "", errors.New("commit message is required")
	}
	out, err := runGit(ctx, dir, "commit", "-m", msg)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// ListBranches lists local branches.
func ListBranches(ctx context.Context, dir string) ([]BranchInfo, error) {
	out, err := runGit(ctx, dir, "for-each-ref", "--format=%(HEAD)%09%(refname:short)%09%(upstream:short)", "refs/heads")
	if err != nil {
		return nil, err
	}
	var branches []BranchInfo
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 2 {
			continue
		}
		bi := BranchInfo{
			Current: strings.TrimSpace(parts[0]) == "*",
			Name:    parts[1],
		}
		if len(parts) >= 3 {
			bi.Upstream = parts[2]
		}
		branches = append(branches, bi)
	}
	if branches == nil {
		branches = []BranchInfo{}
	}
	return branches, nil
}

// CheckoutBranch switches to an existing branch or creates a new one.
func CheckoutBranch(ctx context.Context, dir, name string, create bool) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return errors.New("branch name is required")
	}
	if create {
		_, err := runGit(ctx, dir, "checkout", "-b", name)
		return err
	}
	_, err := runGit(ctx, dir, "checkout", name)
	return err
}

// Pull runs `git pull --ff-only`.
func Pull(ctx context.Context, dir string) (string, error) {
	out, err := runGit(ctx, dir, "pull", "--ff-only")
	return strings.TrimSpace(out), err
}

// Push pushes the current branch (setting upstream automatically if needed).
func Push(ctx context.Context, dir, branch string, setUpstream bool) (string, error) {
	args := []string{"push"}
	if setUpstream && branch != "" {
		args = append(args, "-u", "origin", branch)
	}
	out, err := runGit(ctx, dir, args...)
	return strings.TrimSpace(out), err
}

// CompareURL builds a GitHub / GitHub Enterprise compare URL to open a PR in
// the browser when the `gh` CLI is not installed or authenticated.
func CompareURL(remote RemoteInfo, base, head, title string) string {
	if remote.WebURL == "" || head == "" {
		return ""
	}
	if base == "" {
		base = "main"
	}
	u := fmt.Sprintf("%s/compare/%s...%s?expand=1", remote.WebURL, url.PathEscape(base), url.PathEscape(head))
	if title != "" {
		u += "&title=" + url.QueryEscape(title)
	}
	return u
}

// CreatePR creates a Pull Request using `gh pr create` (with GHE host support)
// or returns a browser fallback URL when `gh` is unavailable.
func CreatePR(ctx context.Context, dir string, remote RemoteInfo, req CreatePRRequest) (CreatePRResult, error) {
	fallback := CompareURL(remote, req.Base, req.Head, req.Title)
	ghPath := FindGH()
	if ghPath == "" {
		return CreatePRResult{
			Created:     false,
			FallbackURL: fallback,
			Message:     "GitHub CLI (gh) is not installed; open the compare URL in your browser to create the PR.",
		}, nil
	}

	args := []string{"pr", "create", "--title", req.Title, "--body", req.Body}
	if req.Base != "" {
		args = append(args, "--base", req.Base)
	}
	if req.Head != "" {
		args = append(args, "--head", req.Head)
	}
	if req.Draft {
		args = append(args, "--draft")
	}

	out, err := runGH(ctx, dir, remote.Host, args...)
	if err != nil {
		return CreatePRResult{
			Created:     false,
			FallbackURL: fallback,
			Message:     err.Error(),
		}, nil
	}
	prURL := extractURL(out)
	return CreatePRResult{
		Created:     true,
		URL:         prURL,
		FallbackURL: fallback,
		Message:     strings.TrimSpace(out),
	}, nil
}

// ListPRs lists open Pull Requests via `gh pr list`.
func ListPRs(ctx context.Context, dir string, remote RemoteInfo) ([]PRSummary, error) {
	if FindGH() == "" {
		return []PRSummary{}, nil
	}
	out, err := runGH(ctx, dir, remote.Host, "pr", "list", "--state", "open", "--limit", "15",
		"--json", "number,title,state,url,headRefName,baseRefName,isDraft,author,reviewDecision,updatedAt")
	if err != nil {
		return nil, err
	}
	var raw []struct {
		Number         int    `json:"number"`
		Title          string `json:"title"`
		State          string `json:"state"`
		URL            string `json:"url"`
		HeadRefName    string `json:"headRefName"`
		BaseRefName    string `json:"baseRefName"`
		IsDraft        bool   `json:"isDraft"`
		ReviewDecision string `json:"reviewDecision"`
		UpdatedAt      string `json:"updatedAt"`
		Author         struct {
			Login string `json:"login"`
		} `json:"author"`
	}
	if err := json.Unmarshal([]byte(out), &raw); err != nil {
		return nil, err
	}
	prs := make([]PRSummary, 0, len(raw))
	for _, r := range raw {
		prs = append(prs, PRSummary{
			Number:         r.Number,
			Title:          r.Title,
			State:          r.State,
			URL:            r.URL,
			HeadRef:        r.HeadRefName,
			BaseRef:        r.BaseRefName,
			IsDraft:        r.IsDraft,
			Author:         r.Author.Login,
			ReviewDecision: r.ReviewDecision,
			UpdatedAt:      r.UpdatedAt,
		})
	}
	return prs, nil
}

// ListWorkflowRuns fetches recent GitHub Actions runs via `gh run list`.
func ListWorkflowRuns(ctx context.Context, dir string, remote RemoteInfo) ([]WorkflowRun, error) {
	if FindGH() == "" {
		return []WorkflowRun{}, nil
	}
	out, err := runGH(ctx, dir, remote.Host, "run", "list", "--limit", "15",
		"--json", "databaseId,displayTitle,workflowName,status,conclusion,event,headBranch,headSha,url,createdAt,updatedAt")
	if err != nil {
		return nil, err
	}
	var raw []struct {
		DatabaseID   int64  `json:"databaseId"`
		DisplayTitle string `json:"displayTitle"`
		WorkflowName string `json:"workflowName"`
		Status       string `json:"status"`
		Conclusion   string `json:"conclusion"`
		Event        string `json:"event"`
		HeadBranch   string `json:"headBranch"`
		HeadSHA      string `json:"headSha"`
		URL          string `json:"url"`
		CreatedAt    string `json:"createdAt"`
		UpdatedAt    string `json:"updatedAt"`
	}
	if err := json.Unmarshal([]byte(out), &raw); err != nil {
		return nil, err
	}
	runs := make([]WorkflowRun, 0, len(raw))
	for _, r := range raw {
		sha := r.HeadSHA
		if len(sha) > 7 {
			sha = sha[:7]
		}
		runs = append(runs, WorkflowRun{
			ID:              r.DatabaseID,
			Name:            r.DisplayTitle,
			WorkflowName:    r.WorkflowName,
			Status:          r.Status,
			Conclusion:      r.Conclusion,
			Event:           r.Event,
			Branch:          r.HeadBranch,
			HeadSHA:         sha,
			URL:             r.URL,
			CreatedAt:       r.CreatedAt,
			UpdatedAt:       r.UpdatedAt,
			WaitingApproval: strings.EqualFold(r.Status, "waiting"),
		})
	}
	return runs, nil
}

// TriggerWorkflow dispatches a workflow_dispatch GitHub Actions run for a target stage.
func TriggerWorkflow(ctx context.Context, dir string, remote RemoteInfo, workflowFile, ref, target string) (string, error) {
	if FindGH() == "" {
		return "", errors.New("GitHub CLI (gh) is not installed")
	}
	if workflowFile == "" {
		workflowFile = "databricks-deploy.yml"
	}
	args := []string{"workflow", "run", workflowFile}
	if ref != "" {
		args = append(args, "--ref", ref)
	}
	if target != "" {
		args = append(args, "-f", "target="+target)
	}
	out, err := runGH(ctx, dir, remote.Host, args...)
	return strings.TrimSpace(out), err
}

func runGit(ctx context.Context, dir string, args ...string) (string, error) {
	gitPath := FindGit()
	if gitPath == "" {
		return "", errors.New("git is not installed")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, gitPath, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	hideWindow(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg == "" {
			msg = err.Error()
		}
		return "", errors.New(msg)
	}
	return stdout.String(), nil
}

func runGH(ctx context.Context, dir, host string, args ...string) (string, error) {
	ghPath := FindGH()
	if ghPath == "" {
		return "", errors.New("GitHub CLI (gh) is not installed")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, ghPath, args...)
	cmd.Dir = dir
	env := os.Environ()
	if host != "" {
		env = append(env, "GH_HOST="+host)
	}
	cmd.Env = env
	hideWindow(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg == "" {
			msg = err.Error()
		}
		return "", errors.New(msg)
	}
	return stdout.String(), nil
}

func runQuick(ctx context.Context, dir, bin string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	hideWindow(cmd)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func extractURL(s string) string {
	for _, field := range strings.Fields(s) {
		if strings.HasPrefix(field, "https://") || strings.HasPrefix(field, "http://") {
			return field
		}
	}
	return ""
}
