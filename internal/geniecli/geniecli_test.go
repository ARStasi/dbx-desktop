package geniecli

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

func TestVersionAtLeast(t *testing.T) {
	cases := []struct {
		v    string
		want bool
	}{
		{"0.240.0", false},
		{"0.999.9", false},
		{"1.0.0", true},
		{"v1.2.3", true},
		{"2.0.0", true},
		{"", false},
	}
	for _, tc := range cases {
		if got := versionAtLeast(tc.v, 1, 0, 0); got != tc.want {
			t.Errorf("versionAtLeast(%q, 1,0,0) = %v, want %v", tc.v, got, tc.want)
		}
	}
}

func TestBuildArgs(t *testing.T) {
	got := BuildArgs(RunOptions{
		WorkDir: "/tmp/queries",
		Mode:    ModeEdit,
	})
	want := []string{"exec", "-s", "workspace-write", "-C", "/tmp/queries", "--json", "--skip-git-repo-check", "-"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("new session args:\ngot  %v\nwant %v", got, want)
	}

	gotResume := BuildArgs(RunOptions{
		WorkDir:  "/tmp/queries",
		Mode:     ModeAsk,
		ThreadID: "thread-abc",
	})
	wantResume := []string{"exec", "-s", "read-only", "-C", "/tmp/queries", "resume", "--json", "--skip-git-repo-check", "thread-abc", "-"}
	if !reflect.DeepEqual(gotResume, wantResume) {
		t.Fatalf("resume args:\ngot  %v\nwant %v", gotResume, wantResume)
	}
}

func TestBuildEnv(t *testing.T) {
	base := []string{
		"PATH=/usr/bin",
		"DATABRICKS_HOST=https://stale.example.com",
		"DATABRICKS_TOKEN=stale",
		"DATABRICKS_CONFIG_PROFILE=OLD",
		"HOME=/home/user",
	}
	env := BuildEnv(base, "/opt/genie/genie", "/opt/homebrew/bin/databricks", "/home/user/.databrickscfg", "PROD")
	m := map[string]string{}
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if ok {
			m[k] = v
		}
	}
	if m["DATABRICKS_CONFIG_PROFILE"] != "PROD" {
		t.Fatalf("profile = %q, want PROD", m["DATABRICKS_CONFIG_PROFILE"])
	}
	if m["DATABRICKS_CONFIG_FILE"] != "/home/user/.databrickscfg" {
		t.Fatalf("config file = %q", m["DATABRICKS_CONFIG_FILE"])
	}
	if _, ok := m["DATABRICKS_HOST"]; ok {
		t.Fatal("stale DATABRICKS_HOST should be stripped")
	}
	if _, ok := m["DATABRICKS_TOKEN"]; ok {
		t.Fatal("stale DATABRICKS_TOKEN should be stripped")
	}
	wantPrefix := filepath.Dir("/opt/homebrew/bin/databricks") + string(os.PathListSeparator) + filepath.Dir("/opt/genie/genie")
	if !strings.HasPrefix(m["PATH"], wantPrefix) {
		t.Fatalf("PATH = %q, want prefix %q", m["PATH"], wantPrefix)
	}
}

func TestParseEventLine(t *testing.T) {
	lines := []struct {
		json string
		kind string
	}{
		{`{"type":"thread.started","thread_id":"thr-1"}`, "thread"},
		{`{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"Checking schema"}}`, "reasoning"},
		{`{"type":"item.completed","item":{"id":"i2","type":"command_execution","command":"databricks genie ask 'top tables'","aggregated_output":"orders","exit_code":0,"status":"completed"}}`, "tool"},
		{`{"type":"item.completed","item":{"id":"i3","type":"file_change","changes":[{"path":"q.sql","kind":"update"}],"status":"completed"}}`, "file_change"},
		{`{"type":"item.completed","item":{"id":"i4","type":"agent_message","text":"Updated q.sql"}}`, "message"},
		{`{"type":"turn.completed","usage":{"input_tokens":120,"output_tokens":45}}`, "turn_done"},
		{`{"type":"turn.failed","error":{"message":"Quota exceeded"}}`, "error"},
	}

	for _, tc := range lines {
		ev, ok := ParseEventLine("run-1", tc.json)
		if !ok {
			t.Fatalf("expected ok for %s", tc.json)
		}
		if ev.Kind != tc.kind {
			t.Errorf("line %s: kind = %q, want %q", tc.json, ev.Kind, tc.kind)
		}
		if ev.RunID != "run-1" {
			t.Errorf("runId = %q, want run-1", ev.RunID)
		}
	}
}

func TestBuildPromptNotebookContext(t *testing.T) {
	p := BuildPrompt(PromptContext{
		Surface:       "notebook",
		Profile:       "dev",
		Host:          "https://dbc.cloud.databricks.com",
		IsProd:        true,
		Mode:          ModeAsk,
		FilePath:      "/tmp/nb.py",
		ComputeName:   "Serverless",
		CellIndex:     2,
		CellLanguage:  "sql",
		CellSource:    "%sql\nSELECT * FROM bad_table",
		LastError:     "TABLE_OR_VIEW_NOT_FOUND",
		ActiveContent: "# Databricks notebook source\nprint(1)",
		Prompt:        "Fix this error",
	})
	for _, want := range []string{
		"Databricks Notebook",
		"[PRODUCTION]",
		"# COMMAND ----------",
		"Focused cell: #2 (sql)",
		"TABLE_OR_VIEW_NOT_FOUND",
		"Fix this error",
	} {
		if !strings.Contains(p, want) {
			t.Errorf("prompt missing %q:\n%s", want, p)
		}
	}
}

func TestRunSimulatedCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fixture is unix-only")
	}
	dir := t.TempDir()
	script := filepath.Join(dir, "fake-genie")
	body := "#!/bin/sh\n" +
		"cat >/dev/null\n" +
		"printf '%s\\n' '{\"type\":\"thread.started\",\"thread_id\":\"thr-42\"}'\n" +
		"printf '%s\\n' '{\"type\":\"item.completed\",\"item\":{\"id\":\"m1\",\"type\":\"agent_message\",\"text\":\"Here is your query:\\n```sql\\nSELECT 1\\n```\"}}'\n" +
		"printf '%s\\n' '{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5}}'\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}

	var events []StreamEvent
	res, err := Run(context.Background(), RunOptions{
		RunID:   "r1",
		CLIPath: script,
		WorkDir: dir,
		Mode:    ModeAsk,
		Prompt:  "Write SELECT 1",
	}, func(ev StreamEvent) {
		events = append(events, ev)
	})
	if err != nil {
		t.Fatalf("Run error: %v", err)
	}
	if res.ThreadID != "thr-42" {
		t.Fatalf("ThreadID = %q, want thr-42", res.ThreadID)
	}
	if !strings.Contains(res.FinalMessage, "SELECT 1") {
		t.Fatalf("FinalMessage = %q", res.FinalMessage)
	}
	if res.InputTokens != 10 || res.OutputTokens != 5 {
		t.Fatalf("tokens = (%d,%d), want (10,5)", res.InputTokens, res.OutputTokens)
	}
	if len(events) < 4 || events[len(events)-1].Kind != "done" {
		t.Fatalf("unexpected events: %+v", events)
	}
}
