package main

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"dbx-desktop/internal/geniecli"
)

func TestGenieServiceRunDetectsFileEdit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fixture is unix-only")
	}
	dir := t.TempDir()
	sqlFile := filepath.Join(dir, "query.sql")
	if err := os.WriteFile(sqlFile, []byte("SELECT 1;\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	fakeCLI := filepath.Join(dir, "genie")
	script := "#!/bin/sh\n" +
		"cat >/dev/null\n" +
		"printf 'SELECT 2;\\n' > '" + sqlFile + "'\n" +
		"printf '%s\\n' '{\"type\":\"thread.started\",\"thread_id\":\"thr-edit\"}'\n" +
		"printf '%s\\n' '{\"type\":\"item.completed\",\"item\":{\"id\":\"f1\",\"type\":\"file_change\",\"changes\":[{\"path\":\"query.sql\",\"kind\":\"update\"}],\"status\":\"completed\"}}'\n" +
		"printf '%s\\n' '{\"type\":\"item.completed\",\"item\":{\"id\":\"m1\",\"type\":\"agent_message\",\"text\":\"Changed 1 to 2.\"}}'\n" +
		"printf '%s\\n' '{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":5,\"output_tokens\":3}}'\n"
	if err := os.WriteFile(fakeCLI, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	var events []geniecli.StreamEvent
	svc := &GenieService{
		running: map[string]context.CancelFunc{},
		emit: func(ev geniecli.StreamEvent) {
			events = append(events, ev)
		},
		detectFn: func(context.Context) geniecli.Info {
			return geniecli.Info{Found: true, Path: fakeCLI, Version: "0.5.1", DatabricksCLIReady: true, Configured: true}
		},
	}

	resp, err := svc.Run(GenieRunRequest{
		RunID:         "run-1",
		Surface:       "sql",
		Mode:          geniecli.ModeEdit,
		FilePath:      sqlFile,
		FileName:      "query.sql",
		ActiveContent: "SELECT 1;\n",
		Prompt:        "Change 1 to 2",
	})
	if err != nil {
		t.Fatalf("Run error: %v", err)
	}
	if resp.ThreadID != "thr-edit" {
		t.Fatalf("ThreadID = %q, want thr-edit", resp.ThreadID)
	}
	if !resp.FileUpdated {
		t.Fatal("expected FileUpdated=true")
	}
	if strings.TrimSpace(resp.UpdatedContent) != "SELECT 2;" {
		t.Fatalf("UpdatedContent = %q, want SELECT 2;", resp.UpdatedContent)
	}
	if len(resp.FilesChanged) != 1 || resp.FilesChanged[0].Path != "query.sql" {
		t.Fatalf("FilesChanged = %+v", resp.FilesChanged)
	}
	if len(events) == 0 {
		t.Fatal("expected streamed events")
	}
}
