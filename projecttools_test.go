package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"dbx-desktop/internal/discovery"
	"dbx-desktop/internal/projects"
	"github.com/databricks/databricks-sdk-go/service/jobs"
	"github.com/databricks/databricks-sdk-go/service/pipelines"
)

func TestProjectJobProjection(t *testing.T) {
	j := jobs.JobSettings{Tasks: []jobs.Task{{TaskKey: "load", ExistingClusterId: "2140", DependsOn: []jobs.TaskDependency{{TaskKey: "sort"}, {TaskKey: "read"}}, NotebookTask: &jobs.NotebookTask{NotebookPath: "/dev/path/file", BaseParameters: map[string]string{"token": "excluded"}}}}}
	a := projectJobFields(&j, "/dev/path")
	j.Tasks[0].NotebookTask.NotebookPath = "/prod/path/file"
	j.Tasks[0].ExistingClusterId = "90080"
	slices.Reverse(j.Tasks[0].DependsOn)
	b := projectJobFields(&j, "/prod/path")
	if !reflect.DeepEqual(a, b) || strings.Contains(comparisonJSON(a), "excluded") {
		t.Fatalf("volatile or sensitive fields changed the diff %+v %+v", a, b)
	}
	j.Tasks[0].DependsOn = nil
	if reflect.DeepEqual(a, projectJobFields(&j, "/prod/path")) {
		t.Fatal("missed changed dependency")
	}
	p := projectPipelineFields(&pipelines.PipelineSpec{Configuration: map[string]string{"token": "excluded"}, Serverless: true}, "")
	if strings.Contains(comparisonJSON(p), "excluded") || p["Serverless"] != "true" {
		t.Fatal(p)
	}
}

func TestCompareBindsVerifiedProjectIdentity(t *testing.T) {
	f := newJobFixture(t)
	p := NewProjectService(f.service)
	d, err := p.CreateProject(projects.ScaffoldRequest{Name: "ex", ParentDir: t.TempDir(), Stages: []projects.StageConfig{{Name: "dev"}}})
	if err != nil {
		t.Fatal(err)
	}
	if err = p.BindStageProfile(d.Entry.ID, "dev", "dev"); err != nil {
		t.Fatal(err)
	}
	req := CompareRequest{ProjectID: d.Entry.ID, Identity: discovery.Identity{Profile: "dev", User: "reader", WorkspaceID: "11"}, Stage: "dev", Kind: "job", Resource: "7"}
	snap, err := p.CompareStage(context.Background(), req)
	if err != nil || !strings.Contains(snap.Fields["Task / report / dependencies"], "load") {
		t.Fatal(snap, err)
	}
	req.Identity.WorkspaceID = "99"
	if _, err = p.CompareStage(context.Background(), req); err == nil {
		t.Fatal("cross-workspace mapping")
	}
	if f.posts.Load() != 0 {
		t.Fatal("metadata comparison started a write")
	}
}

func TestSearchPreviewConflictAndUndo(t *testing.T) {
	if _, e := exec.LookPath("git"); e != nil {
		t.Skip("git unavailable")
	}
	f := newJobFixture(t)
	p := NewProjectService(f.service)
	d, err := p.CreateProject(projects.ScaffoldRequest{Name: "ex", ParentDir: t.TempDir(), Stages: []projects.StageConfig{{Name: "dev"}}})
	if err != nil {
		t.Fatal(err)
	}
	root := d.Entry.Path
	write := func(path, txt string) {
		if e := os.WriteFile(filepath.Join(root, path), []byte(txt), 0600); e != nil {
			t.Fatal(e)
		}
	}
	write("first.py", "needle needle")
	write("second.py", "needle")
	write(".gitignore", "skip.py\n")
	write("skip.py", "needle")
	write("credentials.json", "needle")
	write("b.sql", "needle\x00")
	write("secret.py", "needle")
	_ = os.Symlink(filepath.Join(root, "first.py"), filepath.Join(root, "linked.py"))
	preview, e := p.SearchProject(context.Background(), d.Entry.ID, "needle", "next", "")
	if e != nil || len(preview.Result.Matches) != 2 {
		t.Fatalf("%+v %v", preview, e)
	}
	write("first.py", "external change")
	applied, e := p.ApplyProjectEdits(preview.Ticket, []string{"first.py", "second.py", "skip.py"}, true)
	if e != nil || !slices.Equal(applied.Changed, []string{"second.py"}) || !slices.Equal(applied.Conflicts, []string{"first.py"}) {
		t.Fatal(applied, e)
	}
	if _, e = p.ApplyProjectEdits(preview.Ticket, nil, true); e == nil {
		t.Fatal("reused edit")
	}
	read := func(name string) string { b, _ := os.ReadFile(filepath.Join(root, name)); return string(b) }
	if read("second.py") != "next" {
		t.Fatal("edit failed")
	}
	if _, e = p.ApplyProjectEdits(applied.Undo, nil, true); e != nil || read("first.py") != "external change" || read("second.py") != "needle" || read("skip.py") != "needle" {
		t.Fatal("unsafe undo", e)
	}
}

func TestPythonAnalysisDoesNotRunBuffer(t *testing.T) {
	if checkPython() == "" {
		t.Skip("no Python")
	}
	p := &ProjectService{}
	r, e := p.InspectPython(context.Background(), "raise RuntimeError()\ndef example():\n  pass", 2, 0)
	if e != nil || len(r.Symbols) != 1 || r.Symbols[0].Name != "example" {
		t.Fatal(r, e)
	}
	r, e = p.InspectPython(context.Background(), "def foo(:", 1, 0)
	if e != nil || r.Diagnostic == "" || r.Line != 1 {
		t.Fatal(r, e)
	}
}
