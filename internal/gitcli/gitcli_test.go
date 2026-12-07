package gitcli

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseRemoteURLGitHubAndEnterprise(t *testing.T) {
	cases := []struct {
		raw        string
		host       string
		owner      string
		repo       string
		enterprise bool
		webURL     string
	}{
		{
			raw:        "https://github.com/acme/data-platform.git",
			host:       "github.com",
			owner:      "acme",
			repo:       "data-platform",
			enterprise: false,
			webURL:     "https://github.com/acme/data-platform",
		},
		{
			raw:        "git@github.corp.example.com:analytics/lakeflow-bundles.git",
			host:       "github.corp.example.com",
			owner:      "analytics",
			repo:       "lakeflow-bundles",
			enterprise: true,
			webURL:     "https://github.corp.example.com/analytics/lakeflow-bundles",
		},
		{
			raw:        "https://ghe.internal.net/team/proj",
			host:       "ghe.internal.net",
			owner:      "team",
			repo:       "proj",
			enterprise: true,
			webURL:     "https://ghe.internal.net/team/proj",
		},
	}

	for _, tc := range cases {
		got := ParseRemoteURL("origin", tc.raw)
		if got.Host != tc.host || got.Owner != tc.owner || got.Repo != tc.repo || got.IsEnterprise != tc.enterprise || got.WebURL != tc.webURL {
			t.Errorf("ParseRemoteURL(%q) = %+v, want host=%s owner=%s repo=%s ent=%v web=%s",
				tc.raw, got, tc.host, tc.owner, tc.repo, tc.enterprise, tc.webURL)
		}
	}

	r := ParseRemoteURL("origin", "git@github.corp.example.com:analytics/lakeflow-bundles.git")
	u := CompareURL(r, "main", "promote/prod", "Promote to Prod")
	if !strings.HasPrefix(u, "https://github.corp.example.com/analytics/lakeflow-bundles/compare/main...promote%2Fprod") {
		t.Fatalf("unexpected compare URL: %s", u)
	}
}

func TestLocalGitEndToEnd(t *testing.T) {
	if FindGit() == "" {
		t.Skip("git binary not installed")
	}
	dir := t.TempDir()
	ctx := context.Background()

	if err := InitRepo(ctx, dir, "main"); err != nil {
		t.Fatalf("InitRepo: %v", err)
	}
	// Configure test commit identity locally inside the temp repo.
	for _, args := range [][]string{
		{"config", "user.name", "Test Dev"},
		{"config", "user.email", "dev@example.com"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v (%s)", args, err, out)
		}
	}

	f := filepath.Join(dir, "query.sql")
	if err := os.WriteFile(f, []byte("SELECT 1;\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := Status(ctx, dir)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if !st.IsRepo || st.Clean || len(st.Changes) != 1 || !st.Changes[0].Untracked {
		t.Fatalf("unexpected initial status: %+v", st)
	}

	diff, err := Diff(ctx, dir, "query.sql", false)
	if err != nil || !strings.Contains(diff, "+SELECT 1;") {
		t.Fatalf("unexpected untracked diff: %q (err=%v)", diff, err)
	}

	if err := Stage(ctx, dir, []string{"query.sql"}); err != nil {
		t.Fatalf("Stage: %v", err)
	}
	if _, err := Commit(ctx, dir, "Initial SQL query"); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	st, err = Status(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if !st.Clean || len(st.RecentCommits) != 1 || st.RecentCommits[0].Subject != "Initial SQL query" {
		t.Fatalf("unexpected post-commit status: %+v", st)
	}

	if err := CheckoutBranch(ctx, dir, "feature/test", true); err != nil {
		t.Fatalf("CheckoutBranch: %v", err)
	}
	branches, err := ListBranches(ctx, dir)
	if err != nil || len(branches) != 2 {
		t.Fatalf("expected 2 branches, got %+v (err=%v)", branches, err)
	}
}
