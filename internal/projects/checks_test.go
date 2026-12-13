package projects

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestCIBlocksDeployOnRequiredFailure(t *testing.T) {
	cfg := PipelineConfig{Stages: []StageConfig{{Name: "dev", RequiredChecks: []string{"fail"}}}}
	generated := GenerateGitHubActions("checks", cfg)
	var flow map[string]any
	if err := yaml.Unmarshal([]byte(generated), &flow); err != nil {
		t.Fatal(err)
	}
	pos := strings.Index(generated, "Run required project checks")
	if pos < 0 || pos >= strings.Index(generated, "databricks bundle deploy") {
		t.Fatal("required checks not before deployment")
	}
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python unavailable")
	}
	root := t.TempDir()
	if err = os.Mkdir(filepath.Join(root, ".dbx-desktop"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, ChecksPath), []byte(`{"version":1,"tests":[{"name":"fail","kind":"sql","assertion":"scalar","path":"sample.sql","expected":"2"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, "sample.sql"), []byte("SELECT 1"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, "databricks"), []byte("#!/bin/sh\necho '"+`{"state":"RUNNING","statement_id":"1","status":{"state":"SUCCEEDED"},"result":{"data_array":[["1"]]},"manifest":{}}`+"'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{"1", "2"} {
		if err = os.WriteFile(filepath.Join(root, ChecksPath), []byte(`{"version":1,"tests":[{"name":"fail","kind":"sql","assertion":"scalar","path":"sample.sql","expected":"`+value+`"}]}`), 0600); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(py, "-I", "-c", ciChecks)
		cmd.Dir = root
		cmd.Env = []string{"PATH=" + root, `DBX_CHECK_STAGE={"name":"dev","warehouse":"fixture","catalog":"","schema":"","checks":["fail"]}`}
		out, err := cmd.CombinedOutput()
		if (err == nil) != (value == "1") {
			t.Fatalf("expected %s: %s %v", value, out, err)
		}
	}
}
