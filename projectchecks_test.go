package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"dbx-desktop/internal/dbcli"
	"dbx-desktop/internal/projects"
)

func TestProjectCheckBoundToInputsAndIdentity(t *testing.T) {
	f := newJobFixture(t)
	f.service.cli = &dbcli.Info{Found: true, Path: "/bin/echo"}
	ps := NewProjectService(f.service)
	d, err := ps.CreateProject(projects.ScaffoldRequest{ParentDir: t.TempDir(), Name: "example", Stages: []projects.StageConfig{{Name: "dev", Catalog: "test_catalog", WarehouseID: "fixture", RequiredChecks: []string{"row_count"}}}})
	if err != nil {
		t.Fatal(err)
	}
	id := d.Entry.ID
	if err = ps.BindStageProfile(id, "dev", "dev"); err != nil {
		t.Fatal(err)
	}
	if err = ps.WriteFile(id, "checks.sql", "SELECT 1"); err != nil {
		t.Fatal(err)
	}
	if err = ps.WriteFile(id, projects.ChecksPath, `{"version":1,"tests":[{"name":"row_count","kind":"sql","path":"checks.sql","assertion":"rows","expected":"1"}]}`); err != nil {
		t.Fatal(err)
	}
	if _, err = ps.DeployStage(id, "dev", "a"); err == nil {
		t.Fatal("deployment allowed without evidence")
	}
	p, err := ps.ProjectChecks(id, "dev", f.scope)
	if err != nil {
		t.Fatal(err)
	}
	req := CheckRequest{ProjectID: id, Stage: "dev", Scope: f.scope, Names: p.Target.Required, Confirmed: true, Digest: p.Target.Digest, RunID: "fixture"}
	f.stoppedWarehouse.Store(true)
	blocked, err := ps.RunProjectChecks(req)
	if err != nil || len(blocked.Missing) != 1 || f.posts.Load() != 0 {
		t.Fatal("checks must not start stopped compute", err, f.posts.Load())
	}
	f.stoppedWarehouse.Store(false)
	f.status.Store(503)
	isolated := req
	isolated.CreateSchema = true
	if _, err := ps.RunProjectChecks(isolated); err == nil || !strings.Contains(err.Error(), "leftovers") || f.posts.Load() != 1 {
		t.Fatalf("uncertain schema creation must stop after one attempt: %v (%d submissions)", err, f.posts.Load())
	}
	f.status.Store(200)
	result, err := ps.RunProjectChecks(req)
	if err != nil || len(result.Missing) != 0 {
		t.Fatalf("run %+v: %v", result, err)
	}
	deployment, err := ps.DeployStage(id, "dev", "b")
	if err != nil || !deployment.Success {
		t.Fatalf("verified stage did not deploy %+v: %v", deployment, err)
	}
	if err = ps.WriteFile(id, "checks.sql", "SELECT 2"); err != nil {
		t.Fatal(err)
	}
	if _, err = ps.DeployStage(id, "dev", "c"); err == nil {
		t.Fatal("accepted stale evidence")
	}
	if _, err = ps.RunProjectChecks(req); err == nil {
		t.Fatal("ran changed code")
	}
	if err = os.Remove(filepath.Join(d.Entry.Path, projects.ChecksPath)); err != nil {
		t.Fatal(err)
	}
	if _, err = ps.DeployStage(id, "dev", "d"); err == nil {
		t.Fatal("gate silently removed")
	}
	history := ps.history(id, "dev")
	if len(history) == 0 || history[0].Name != "@deploy" || history[0].Status != "passed" {
		t.Fatalf("missing deployment history: %+v", history)
	}
}
func TestProjectUnsuccessfulChecksInvalidatePass(t *testing.T) {
	target := CheckEvent{Name: "one", Digest: "hash", Required: []string{"one"}, Actor: "user", WorkspaceID: "11", Stage: "test"}
	pass := target
	pass.Status = "passed"
	for _, status := range []string{"pending", "cancelled", "timed out", "assertion failed", "execution failed", "skipped"} {
		latest := target
		latest.Status = status
		if len(missingChecks(target, []CheckEvent{latest, pass})) == 0 {
			t.Errorf("accepted %s", status)
		}
	}
	target.WorkspaceID = "12"
	if len(missingChecks(target, []CheckEvent{pass})) == 0 {
		t.Fatal("wrong workspace")
	}
	for _, status := range []string{"skipped", "errors", "failures"} {
		if got := pytestOutcome([]byte(`<testsuites><testsuite tests="1" `+status+`="1" /></testsuites>`), nil); got == "passed" {
			t.Fatal(status)
		}
	}
}
func TestProjectChecksManifestBoundaries(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, ".dbx-desktop"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, projects.ChecksPath), []byte(`{"version":1,"tests":[{"name":"outside","kind":"pytest","path":"../data"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := projects.LoadChecks(dir, "dev", nil); err == nil {
		t.Fatal("accepted outside path")
	}
	for _, assertion := range []string{"rows", "unique", "not_null", "scalar"} {
		sql, _, err := projects.AssertionSQL(projects.Check{Assertion: assertion, Column: "number"}, "SELECT 1 AS number;")
		if err != nil || !strings.Contains(sql, "SELECT 1") {
			t.Fatalf("%s: %v", assertion, err)
		}
	}
}
