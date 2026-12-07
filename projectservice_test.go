package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"dbx-desktop/internal/dbcfg"
	"dbx-desktop/internal/dbcli"
	"dbx-desktop/internal/projects"
	"dbx-desktop/internal/settings"
)

func newTestProjectService(t *testing.T) (*ProjectService, *WorkspaceService) {
	t.Helper()
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "databrickscfg")
	if err := dbcfg.SaveTokenProfile(cfgPath, "corp-dev", "https://dev.example.databricks.net", "tok"); err != nil {
		t.Fatal(err)
	}
	if err := dbcfg.SaveTokenProfile(cfgPath, "corp-ro", "https://ro.example.databricks.net", "tok"); err != nil {
		t.Fatal(err)
	}
	if err := dbcfg.SaveTokenProfile(cfgPath, "corp-prod", "https://prod.example.databricks.net", "tok"); err != nil {
		t.Fatal(err)
	}

	store := settings.New(filepath.Join(dir, "settings.json"))
	_ = store.SetMeta("corp-ro", settings.WorkspaceMeta{
		Nickname: "ReadOnly",
		Security: settings.SecurityPrefs{Level: "read-only", ReadOnly: true, Customized: true},
	})
	_ = store.SetMeta("corp-prod", settings.WorkspaceMeta{
		Nickname: "Prod",
		Prod:     true,
	})

	ws := &WorkspaceService{
		cfgPath: cfgPath,
		store:   store,
		cli:     &dbcli.Info{Found: true, Path: "/bin/echo", Version: "0.240.0"},
	}
	ws.pool = newClientPool(cfgPath, func() string { return "/bin/echo" })
	return NewProjectService(ws), ws
}

func TestProjectServiceAutoBindsByHostAndEnforcesStageGates(t *testing.T) {
	ps, _ := newTestProjectService(t)
	parent := t.TempDir()

	stages := projects.DefaultStages()
	stages[0].Host = "https://dev.example.databricks.net"
	stages[1].Host = "https://ro.example.databricks.net"
	stages[2].Host = "https://prod.example.databricks.net"

	detail, err := ps.CreateProject(projects.ScaffoldRequest{
		ParentDir:         parent,
		Name:              "Enterprise Analytics",
		Stages:            stages,
		IncludeSampleJob:  true,
		IncludeSamplePipe: true,
		GenerateActions:   true,
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	// Teammate-safe auto-binding should match profiles by host URL.
	if detail.StageProfiles["dev"] != "corp-dev" {
		t.Errorf("expected dev auto-bound to corp-dev, got %q", detail.StageProfiles["dev"])
	}
	if detail.StageProfiles["test"] != "corp-ro" {
		t.Errorf("expected test auto-bound to corp-ro, got %q", detail.StageProfiles["test"])
	}
	if detail.StageProfiles["prod"] != "corp-prod" {
		t.Errorf("expected prod auto-bound to corp-prod, got %q", detail.StageProfiles["prod"])
	}

	// PR-gated prod stage must block direct deploy and destroy at the Go boundary.
	if _, err := ps.DeployStage(detail.Entry.ID, "prod", "r1"); err == nil || !strings.Contains(err.Error(), "PR/GitHub Actions gated") {
		t.Fatalf("expected PR-gated error on prod deploy, got: %v", err)
	}
	if _, err := ps.DestroyStage(detail.Entry.ID, "prod", "r2"); err == nil || !strings.Contains(err.Error(), "PR/GitHub Actions gated") {
		t.Fatalf("expected PR-gated error on prod destroy, got: %v", err)
	}

	// Read-only workspace bound to test stage must block deploy and resource run.
	if _, err := ps.DeployStage(detail.Entry.ID, "test", "r3"); err == nil || !strings.Contains(err.Error(), "read-only") {
		t.Fatalf("expected read-only guardrail error on test deploy, got: %v", err)
	}
	if _, err := ps.RunResource(detail.Entry.ID, "test", "enterprise_analytics_job", "r4"); err == nil || !strings.Contains(err.Error(), "read-only") {
		t.Fatalf("expected read-only guardrail error on resource run, got: %v", err)
	}
}

func TestProjectServiceGraduateScratchFile(t *testing.T) {
	ps, _ := newTestProjectService(t)
	scratchDir := t.TempDir()
	src := filepath.Join(scratchDir, "churn_model.py")
	if err := os.WriteFile(src, []byte("# Databricks notebook source\nprint('hi')\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	parent := t.TempDir()
	res, err := ps.GraduateScratchFile(projects.GraduateRequest{
		SourcePath:     src,
		Kind:           "notebook",
		ProjectDir:     parent,
		ProjectName:    "Churn ML",
		CreateNew:      true,
		AddJobTask:     true,
		GenerateAction: true,
	})
	if err != nil {
		t.Fatalf("GraduateScratchFile: %v", err)
	}
	if res.FileRelPath != "src/notebooks/churn_model.py" {
		t.Fatalf("unexpected relPath: %s", res.FileRelPath)
	}
	list, err := ps.ListProjects()
	if err != nil || len(list) != 1 {
		t.Fatalf("expected 1 registered project, got %+v (err=%v)", list, err)
	}
}
