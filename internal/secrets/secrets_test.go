package secrets

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFullNameAndSplit(t *testing.T) {
	full, err := FullName("main", "team_secrets", "openai_api_key")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if full != "main.team_secrets.openai_api_key" {
		t.Fatalf("got %q", full)
	}
	c, s, n, err := SplitFullName(full)
	if err != nil || c != "main" || s != "team_secrets" || n != "openai_api_key" {
		t.Fatalf("split failed: %q %q %q %v", c, s, n, err)
	}
	if _, err := FullName("main", "bad.schema", "key"); err == nil {
		t.Fatal("expected error for dot in schema name")
	}
	if _, _, _, err := SplitFullName("only.two"); err == nil {
		t.Fatal("expected error for two-part name")
	}
}

func TestSuggestedNames(t *testing.T) {
	if got := SuggestedVarName("stripe-api-key"); got != "stripe_api_key" {
		t.Fatalf("got %q", got)
	}
	if got := SuggestedVarName("123token"); got != "secret_123token" {
		t.Fatalf("got %q", got)
	}
	if got := SuggestedEnvVarName("stripe-api-key"); got != "STRIPE_API_KEY" {
		t.Fatalf("got %q", got)
	}
}

func TestSnippetsAndSQL(t *testing.T) {
	py := PythonDbutilsSnippet("main", "app", "db_pass", "db_pass")
	want := `db_pass = dbutils.secrets.get(catalog="main", schema="app", key="db_pass")`
	if py != want {
		t.Fatalf("got %q, want %q", py, want)
	}

	sql := SQLGrantStatements("main", "app", "db_pass", "data-eng", []string{"read_secret", "READ_SECRET"}, true)
	if !strings.Contains(sql, "GRANT USE CATALOG ON CATALOG `main` TO `data-eng`;") ||
		!strings.Contains(sql, "GRANT USE SCHEMA ON SCHEMA `main`.`app` TO `data-eng`;") ||
		!strings.Contains(sql, "GRANT READ_SECRET ON SECRET `main`.`app`.`db_pass` TO `data-eng`;") {
		t.Fatalf("unexpected SQL:\n%s", sql)
	}
}

func TestManifestRoundTripAndResolve(t *testing.T) {
	dir := t.TempDir()
	entries := []ManifestEntry{
		{EnvVar: "STRIPE_KEY", Catalog: "${var.catalog}", Schema: "${var.schema}", Name: "stripe_key", Description: "Billing API", Required: true},
		{EnvVar: "OPENAI_KEY", Catalog: "shared", Schema: "ai", Name: "openai_key"},
	}
	saved, err := SaveManifest(dir, entries)
	if err != nil {
		t.Fatalf("SaveManifest: %v", err)
	}
	if len(saved.Entries) != 2 || saved.Entries[0].EnvVar != "OPENAI_KEY" {
		t.Fatalf("expected sorted entries, got %+v", saved.Entries)
	}
	if _, err := os.Stat(filepath.Join(dir, ".dbx-desktop", "secrets.json")); err != nil {
		t.Fatalf("manifest file missing: %v", err)
	}

	loaded, err := LoadManifest(dir)
	if err != nil || len(loaded.Entries) != 2 {
		t.Fatalf("LoadManifest: %+v %v", loaded, err)
	}
	resolved := ResolveManifest(loaded, map[string]string{
		"catalog": "dev_cat",
		"schema":  "team_sec",
	})
	var stripe ResolvedEntry
	for _, r := range resolved {
		if r.EnvVar == "STRIPE_KEY" {
			stripe = r
		}
	}
	if stripe.ResolvedFullName != "dev_cat.team_sec.stripe_key" {
		t.Fatalf("unexpected resolved full name: %+v", stripe)
	}

	loader := LocalPythonLoaderSnippet("corp-dev", resolved)
	if !strings.Contains(loader, `"STRIPE_KEY": "dev_cat.team_sec.stripe_key"`) || !strings.Contains(loader, `profile: str | None = "corp-dev"`) {
		t.Fatalf("unexpected python loader:\n%s", loader)
	}

	sh := LocalShellSnippet("bash", "corp-dev", resolved)
	if !strings.Contains(sh, `export STRIPE_KEY=`) || !strings.Contains(sh, `--profile "corp-dev"`) {
		t.Fatalf("unexpected bash snippet:\n%s", sh)
	}
	ps := LocalShellSnippet("powershell", "corp-dev", resolved)
	if !strings.Contains(ps, `$env:STRIPE_KEY =`) || !strings.Contains(ps, `--profile corp-dev`) {
		t.Fatalf("unexpected powershell snippet:\n%s", ps)
	}
}
