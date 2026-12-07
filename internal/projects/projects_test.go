package projects

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScaffoldAndScanAndResources(t *testing.T) {
	parent := t.TempDir()
	root, err := ScaffoldProject(ScaffoldRequest{
		ParentDir:         parent,
		Name:              "Revenue Insights",
		IncludeSampleJob:  true,
		IncludeSamplePipe: true,
		GenerateActions:   true,
		DefaultBranch:     "main",
		RunnerLabel:       "self-hosted-linux",
		AuthMethod:        "oidc",
	})
	if err != nil {
		t.Fatalf("ScaffoldProject: %v", err)
	}

	bundle, err := LoadBundle(root)
	if err != nil {
		t.Fatalf("LoadBundle: %v", err)
	}
	if !bundle.Exists || bundle.Name != "revenue_insights" {
		t.Fatalf("unexpected bundle: %+v", bundle)
	}
	if len(bundle.Targets) != 3 {
		t.Fatalf("expected 3 default targets, got %d", len(bundle.Targets))
	}

	pipe, err := LoadPipeline(root, bundle)
	if err != nil {
		t.Fatalf("LoadPipeline: %v", err)
	}
	if len(pipe.Stages) != 3 || pipe.Stages[0].Delivery != DeliveryDirect || pipe.Stages[2].Delivery != DeliveryPRGated {
		t.Fatalf("unexpected default stages: %+v", pipe.Stages)
	}

	inv, err := ListResources(root)
	if err != nil {
		t.Fatalf("ListResources: %v", err)
	}
	if len(inv.Jobs) != 1 {
		t.Fatalf("expected 1 job, got %d", len(inv.Jobs))
	}
	if len(inv.Pipelines) != 1 || !inv.Pipelines[0].Serverless {
		t.Fatalf("expected 1 serverless pipeline, got %+v", inv.Pipelines)
	}

	tree, err := ScanTree(root)
	if err != nil {
		t.Fatalf("ScanTree: %v", err)
	}
	kinds := map[string]string{}
	var walk func(nodes []FileNode)
	walk = func(nodes []FileNode) {
		for _, n := range nodes {
			if !n.IsDir {
				kinds[n.RelPath] = n.Kind
			}
			walk(n.Children)
		}
	}
	walk(tree)
	for rel, want := range map[string]string{
		"databricks.yml":                        "bundle",
		".github/workflows/databricks-deploy.yml": "workflow",
		"src/notebooks/explore.py":              "notebook",
		"src/sql/sample_query.sql":              "sql",
		"resources/main.job.yml":                "job",
		"resources/etl.pipeline.yml":            "pipeline",
	} {
		if got := kinds[rel]; got != want {
			t.Errorf("file %s classified as %q, want %q", rel, got, want)
		}
	}
}

func TestSafeJoinRejectsTraversal(t *testing.T) {
	root := t.TempDir()
	if _, err := SafeJoin(root, "../outside.txt"); err == nil {
		t.Fatal("expected traversal error for ../outside.txt")
	}
	if _, err := SafeJoin(root, "/etc/passwd"); err == nil {
		t.Fatal("expected error for absolute path outside root")
	}
	p, err := SafeJoin(root, "src/sql/query.sql")
	if err != nil {
		t.Fatalf("valid relative path rejected: %v", err)
	}
	if !strings.HasSuffix(filepath.ToSlash(p), "/src/sql/query.sql") {
		t.Fatalf("unexpected resolved path: %s", p)
	}
}

func TestSubstituteVars(t *testing.T) {
	stage := StageConfig{
		Name:    "test",
		Target:  "test",
		Catalog: "test_cat",
		Schema:  "silver",
		Variables: map[string]string{
			"region": "us_east",
		},
	}
	res := SubstituteVars(
		"SELECT '${bundle.target}', '${var.region}', * FROM ${var.catalog}.${var.schema}.orders WHERE x = '${var.missing}'",
		stage,
		map[string]BundleVar{"catalog": {Default: "main"}},
	)
	if !strings.Contains(res.Text, "FROM test_cat.silver.orders") {
		t.Fatalf("expected stage catalog/schema substitution, got: %s", res.Text)
	}
	if !strings.Contains(res.Text, "'test', 'us_east'") {
		t.Fatalf("expected target and custom var substitution, got: %s", res.Text)
	}
	if len(res.Unresolved) != 1 || res.Unresolved[0] != "${var.missing}" {
		t.Fatalf("expected unresolved ${var.missing}, got %+v", res.Unresolved)
	}
}

func TestGraduateFileCreatesProjectAndJob(t *testing.T) {
	scratchDir := t.TempDir()
	src := filepath.Join(scratchDir, "daily_sales.sql")
	if err := os.WriteFile(src, []byte("SELECT 1;"), 0o644); err != nil {
		t.Fatal(err)
	}
	projParent := t.TempDir()
	root, rel, err := GraduateFile(GraduateRequest{
		SourcePath:     src,
		Kind:           "sql",
		ProjectDir:     projParent,
		ProjectName:    "Sales Bundle",
		CreateNew:      true,
		AddJobTask:     true,
		GenerateAction: true,
	})
	if err != nil {
		t.Fatalf("GraduateFile: %v", err)
	}
	if rel != "src/sql/daily_sales.sql" {
		t.Fatalf("unexpected graduated relPath: %s", rel)
	}
	inv, err := ListResources(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(inv.Jobs) != 1 || len(inv.Jobs[0].Tasks) != 1 || inv.Jobs[0].Tasks[0].Kind != "sql" {
		t.Fatalf("expected graduated SQL job task, got %+v", inv.Jobs)
	}
}

func TestGenerateGitHubActionsIncludesGatesAndAuth(t *testing.T) {
	cfg := PipelineConfig{
		DefaultBranch: "main",
		RunnerLabel:   "ghe-runner",
		AuthMethod:    "sp-secret",
		Stages:        DefaultStages(),
	}
	yaml := GenerateGitHubActions("Finance ETL", cfg)
	for _, want := range []string{
		"runs-on: ghe-runner",
		"environment: prod",
		"DATABRICKS_CLIENT_SECRET: ${{ secrets.DATABRICKS_CLIENT_SECRET }}",
		"needs: [deploy_test]",
		"databricks bundle plan -t prod",
		"databricks bundle deploy -t prod",
	} {
		if !strings.Contains(yaml, want) {
			t.Errorf("workflow YAML missing %q", want)
		}
	}
}
