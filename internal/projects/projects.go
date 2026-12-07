package projects

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

const (
	PipelineRelPath = ".dbx-desktop/pipeline.json"
	BundleFileName  = "databricks.yml"
	WorkflowRelPath = ".github/workflows/databricks-deploy.yml"
)

var (
	skipDirs = map[string]bool{
		".git":         true,
		".databricks":  true,
		"node_modules": true,
		"__pycache__":  true,
		".venv":        true,
		"venv":         true,
		".pytest_cache": true,
		".mypy_cache":  true,
		"dist":         true,
		"build":        true,
	}
	varPattern  = regexp.MustCompile(`\$\{(var\.[a-zA-Z0-9_.-]+|bundle\.target)\}`)
	slugInvalid = regexp.MustCompile(`[^a-z0-9_-]+`)
)

// Slug normalizes a name into a safe bundle/file identifier.
func Slug(name string) string {
	s := strings.ToLower(strings.TrimSpace(name))
	s = strings.ReplaceAll(s, " ", "_")
	s = slugInvalid.ReplaceAllString(s, "_")
	s = strings.Trim(s, "_-")
	if s == "" {
		return "databricks_project"
	}
	return s
}

// SafeJoin resolves relPath inside root, rejecting path traversal outside root.
func SafeJoin(root, relPath string) (string, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("resolve project root: %w", err)
	}
	clean := filepath.Clean(filepath.FromSlash(strings.TrimSpace(relPath)))
	if clean == "." || clean == "" {
		return absRoot, nil
	}
	if filepath.IsAbs(clean) {
		rel, err := filepath.Rel(absRoot, clean)
		if err != nil || strings.HasPrefix(rel, "..") {
			return "", errors.New("path is outside the project directory")
		}
		return clean, nil
	}
	joined := filepath.Join(absRoot, clean)
	rel, err := filepath.Rel(absRoot, joined)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", errors.New("path escapes project directory")
	}
	return joined, nil
}

// ScanTree builds a sorted file tree of a project directory.
func ScanTree(root string) ([]FileNode, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	return scanDir(absRoot, absRoot, 0)
}

func scanDir(root, dir string, depth int) ([]FileNode, error) {
	if depth > 8 {
		return nil, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var nodes []FileNode
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() {
			if skipDirs[name] {
				continue
			}
			// Hide dot-folders except .github and .dbx-desktop which hold CI & pipeline config.
			if strings.HasPrefix(name, ".") && name != ".github" && name != ".dbx-desktop" {
				continue
			}
		} else if name == ".DS_Store" || name == "Thumbs.db" {
			continue
		}
		abs := filepath.Join(dir, name)
		rel, _ := filepath.Rel(root, abs)
		relSlash := filepath.ToSlash(rel)
		if e.IsDir() {
			children, err := scanDir(root, abs, depth+1)
			if err != nil {
				continue
			}
			nodes = append(nodes, FileNode{
				Name:     name,
				RelPath:  relSlash,
				AbsPath:  abs,
				IsDir:    true,
				Kind:     "folder",
				Children: children,
			})
		} else {
			nodes = append(nodes, FileNode{
				Name:    name,
				RelPath: relSlash,
				AbsPath: abs,
				IsDir:   false,
				Kind:    classifyFile(abs, relSlash),
			})
		}
	}
	sort.Slice(nodes, func(i, j int) bool {
		if nodes[i].IsDir != nodes[j].IsDir {
			return nodes[i].IsDir
		}
		return strings.ToLower(nodes[i].Name) < strings.ToLower(nodes[j].Name)
	})
	return nodes, nil
}

func classifyFile(absPath, relSlash string) string {
	lower := strings.ToLower(relSlash)
	base := strings.ToLower(filepath.Base(relSlash))
	if base == "databricks.yml" || base == "databricks.yaml" {
		return "bundle"
	}
	if strings.HasPrefix(lower, ".github/workflows/") && (strings.HasSuffix(lower, ".yml") || strings.HasSuffix(lower, ".yaml")) {
		return "workflow"
	}
	ext := strings.ToLower(filepath.Ext(base))
	switch ext {
	case ".sql":
		return "sql"
	case ".py":
		if hasNotebookHeader(absPath) {
			return "notebook"
		}
		return "python"
	case ".md":
		return "markdown"
	case ".yml", ".yaml":
		if strings.HasSuffix(base, ".job.yml") || strings.HasSuffix(base, ".job.yaml") {
			return "job"
		}
		if strings.HasSuffix(base, ".pipeline.yml") || strings.HasSuffix(base, ".pipeline.yaml") {
			return "pipeline"
		}
		if strings.HasPrefix(lower, "resources/") {
			if k := sniffResourceYAML(absPath); k != "" {
				return k
			}
		}
		return "yaml"
	default:
		return "other"
	}
}

func hasNotebookHeader(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	buf := make([]byte, 256)
	n, _ := f.Read(buf)
	head := strings.TrimPrefix(string(buf[:n]), "\ufeff")
	first := strings.SplitN(strings.ReplaceAll(head, "\r\n", "\n"), "\n", 2)[0]
	return strings.TrimSpace(first) == "# Databricks notebook source"
}

func sniffResourceYAML(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var doc struct {
		Resources struct {
			Jobs      map[string]any `yaml:"jobs"`
			Pipelines map[string]any `yaml:"pipelines"`
		} `yaml:"resources"`
	}
	if err := yaml.Unmarshal(b, &doc); err != nil {
		return ""
	}
	if len(doc.Resources.Jobs) > 0 && len(doc.Resources.Pipelines) == 0 {
		return "job"
	}
	if len(doc.Resources.Pipelines) > 0 && len(doc.Resources.Jobs) == 0 {
		return "pipeline"
	}
	if len(doc.Resources.Jobs) > 0 {
		return "job"
	}
	return ""
}

// DefaultStages returns a sensible 3-stage enterprise default pipeline.
func DefaultStages() []StageConfig {
	return []StageConfig{
		{
			Name:        "dev",
			Label:       "Development",
			Target:      "dev",
			Mode:        "development",
			Delivery:    DeliveryDirect,
			Catalog:     "dev_catalog",
			Schema:      "default",
			RequirePlan: false,
		},
		{
			Name:              "test",
			Label:             "Test / QA",
			Target:            "test",
			Mode:              "development",
			Delivery:          DeliveryGuardedDirect,
			GitHubEnvironment: "test",
			Catalog:           "test_catalog",
			Schema:            "default",
			RequirePlan:       true,
			RequireTests:      true,
		},
		{
			Name:              "prod",
			Label:             "Production",
			Target:            "prod",
			Mode:              "production",
			Delivery:          DeliveryPRGated,
			GitHubEnvironment: "prod",
			Catalog:           "prod_catalog",
			Schema:            "analytics",
			RequirePlan:       true,
			RequireTests:      true,
		},
	}
}

// LoadBundle parses databricks.yml in root if present.
func LoadBundle(root string) (BundleManifest, error) {
	p := filepath.Join(root, BundleFileName)
	m := BundleManifest{
		Path:      p,
		Include:   []string{},
		Variables: map[string]BundleVar{},
		Targets:   map[string]BundleTarget{},
	}
	b, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return m, nil
	}
	if err != nil {
		return m, fmt.Errorf("read databricks.yml: %w", err)
	}
	m.Exists = true
	m.RawYAML = string(b)

	var raw struct {
		Bundle struct {
			Name string `yaml:"name"`
		} `yaml:"bundle"`
		Include   []string `yaml:"include"`
		Variables map[string]struct {
			Description string `yaml:"description"`
			Default     any    `yaml:"default"`
		} `yaml:"variables"`
		Targets map[string]struct {
			Mode      string `yaml:"mode"`
			Default   bool   `yaml:"default"`
			Workspace struct {
				Host     string `yaml:"host"`
				RootPath string `yaml:"root_path"`
			} `yaml:"workspace"`
			Variables map[string]any `yaml:"variables"`
		} `yaml:"targets"`
	}
	if err := yaml.Unmarshal(b, &raw); err != nil {
		// Return Exists=true + RawYAML so the user can still view/fix invalid YAML.
		return m, fmt.Errorf("parse databricks.yml: %w", err)
	}
	m.Name = raw.Bundle.Name
	if raw.Include != nil {
		m.Include = raw.Include
	}
	for k, v := range raw.Variables {
		m.Variables[k] = BundleVar{
			Description: v.Description,
			Default:     stringifyScalar(v.Default),
		}
	}
	for name, t := range raw.Targets {
		vars := map[string]string{}
		for vk, vv := range t.Variables {
			vars[vk] = stringifyScalar(vv)
		}
		m.Targets[name] = BundleTarget{
			Name:      name,
			Mode:      t.Mode,
			Default:   t.Default,
			Host:      strings.TrimSpace(t.Workspace.Host),
			RootPath:  strings.TrimSpace(t.Workspace.RootPath),
			Variables: vars,
		}
	}
	return m, nil
}

// SyncBundleFromPipeline updates databricks.yml targets and variables to stay
// in sync with the configured pipeline stages while preserving includes and
// any custom resources sections.
func SyncBundleFromPipeline(root, bundleName string, cfg PipelineConfig) error {
	p := filepath.Join(root, BundleFileName)
	doc := map[string]any{}
	if b, err := os.ReadFile(p); err == nil {
		_ = yaml.Unmarshal(b, &doc)
	}
	if bundleName == "" {
		if existing, ok := doc["bundle"].(map[string]any); ok {
			if n, ok := existing["name"].(string); ok && n != "" {
				bundleName = n
			}
		}
		if bundleName == "" {
			bundleName = Slug(filepath.Base(root))
		}
	}
	doc["bundle"] = map[string]any{"name": Slug(bundleName)}
	if _, ok := doc["include"]; !ok {
		doc["include"] = []string{"resources/*.yml"}
	}

	vars := map[string]any{}
	if existing, ok := doc["variables"].(map[string]any); ok {
		for k, v := range existing {
			vars[k] = v
		}
	}
	if _, ok := vars["catalog"]; !ok {
		vars["catalog"] = map[string]any{"description": "Target Unity Catalog name", "default": "main"}
	}
	if _, ok := vars["schema"]; !ok {
		vars["schema"] = map[string]any{"description": "Target Unity Catalog schema", "default": "default"}
	}
	if _, ok := vars["warehouse_id"]; !ok {
		vars["warehouse_id"] = map[string]any{"description": "SQL warehouse ID for SQL tasks", "default": ""}
	}
	for _, st := range cfg.Stages {
		for k, v := range st.Variables {
			if _, ok := vars[k]; !ok {
				vars[k] = map[string]any{"default": v}
			}
		}
	}
	doc["variables"] = vars

	targets := map[string]any{}
	existingTargets, _ := doc["targets"].(map[string]any)
	for i, st := range cfg.Stages {
		targetName := st.Target
		if targetName == "" {
			targetName = st.Name
		}
		tMap := map[string]any{}
		if prev, ok := existingTargets[targetName].(map[string]any); ok {
			for k, v := range prev {
				tMap[k] = v
			}
		}
		mode := st.Mode
		if mode == "" {
			if targetName == "prod" || targetName == "production" {
				mode = "production"
			} else {
				mode = "development"
			}
		}
		tMap["mode"] = mode
		if i == 0 {
			tMap["default"] = true
		} else {
			delete(tMap, "default")
		}
		wsMap, _ := tMap["workspace"].(map[string]any)
		if wsMap == nil {
			wsMap = map[string]any{}
		}
		if strings.TrimSpace(st.Host) != "" {
			wsMap["host"] = strings.TrimSpace(st.Host)
		}
		if len(wsMap) > 0 {
			tMap["workspace"] = wsMap
		}
		tvars := map[string]any{}
		if st.Catalog != "" {
			tvars["catalog"] = st.Catalog
		}
		if st.Schema != "" {
			tvars["schema"] = st.Schema
		}
		if st.WarehouseID != "" {
			tvars["warehouse_id"] = st.WarehouseID
		}
		for k, v := range st.Variables {
			tvars[k] = v
		}
		if len(tvars) > 0 {
			tMap["variables"] = tvars
		}
		targets[targetName] = tMap
	}
	doc["targets"] = targets

	out, err := marshalYAML(doc)
	if err != nil {
		return err
	}
	return writeFileAtomic(p, out)
}

// LoadPipeline loads .dbx-desktop/pipeline.json, or synthesizes a sensible
// pipeline from databricks.yml targets if no pipeline file exists yet.
func LoadPipeline(root string, bundle BundleManifest) (PipelineConfig, error) {
	p := filepath.Join(root, filepath.FromSlash(PipelineRelPath))
	b, err := os.ReadFile(p)
	if err == nil {
		var cfg PipelineConfig
		if err := json.Unmarshal(b, &cfg); err != nil {
			return PipelineConfig{}, fmt.Errorf("parse %s: %w", PipelineRelPath, err)
		}
		normalizePipeline(&cfg)
		return cfg, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return PipelineConfig{}, err
	}

	cfg := PipelineConfig{
		Version:       1,
		CIProvider:    "github-actions",
		DefaultBranch: "main",
		RunnerLabel:   "ubuntu-latest",
		AuthMethod:    "oidc",
	}
	if bundle.Exists && len(bundle.Targets) > 0 {
		names := make([]string, 0, len(bundle.Targets))
		for k := range bundle.Targets {
			names = append(names, k)
		}
		sortStageNames(names)
		for _, name := range names {
			t := bundle.Targets[name]
			cfg.Stages = append(cfg.Stages, stageFromTarget(name, t))
		}
	} else {
		cfg.Stages = DefaultStages()
	}
	normalizePipeline(&cfg)
	return cfg, nil
}

// SavePipeline writes .dbx-desktop/pipeline.json atomically.
func SavePipeline(root string, cfg PipelineConfig) error {
	normalizePipeline(&cfg)
	p := filepath.Join(root, filepath.FromSlash(PipelineRelPath))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(p, append(b, '\n'))
}

func normalizePipeline(cfg *PipelineConfig) {
	if cfg.Version == 0 {
		cfg.Version = 1
	}
	if cfg.CIProvider == "" {
		cfg.CIProvider = "github-actions"
	}
	if cfg.DefaultBranch == "" {
		cfg.DefaultBranch = "main"
	}
	if cfg.RunnerLabel == "" {
		cfg.RunnerLabel = "ubuntu-latest"
	}
	if cfg.AuthMethod == "" {
		cfg.AuthMethod = "oidc"
	}
	for i := range cfg.Stages {
		st := &cfg.Stages[i]
		if st.Target == "" {
			st.Target = st.Name
		}
		if st.Label == "" {
			st.Label = titleLabel(st.Name)
		}
		if st.Mode == "" {
			if isProdName(st.Name) {
				st.Mode = "production"
			} else {
				st.Mode = "development"
			}
		}
		if st.Delivery == "" {
			st.Delivery = defaultDeliveryFor(st.Name, st.Mode)
		}
		if st.Variables == nil {
			st.Variables = map[string]string{}
		}
	}
}

func stageFromTarget(name string, t BundleTarget) StageConfig {
	mode := t.Mode
	if mode == "" {
		if isProdName(name) {
			mode = "production"
		} else {
			mode = "development"
		}
	}
	delivery := defaultDeliveryFor(name, mode)
	vars := map[string]string{}
	var cat, sch, wh string
	for k, v := range t.Variables {
		switch k {
		case "catalog":
			cat = v
		case "schema":
			sch = v
		case "warehouse_id":
			wh = v
		default:
			vars[k] = v
		}
	}
	ghEnv := ""
	if delivery != DeliveryDirect {
		ghEnv = name
	}
	return StageConfig{
		Name:              name,
		Label:             titleLabel(name),
		Target:            name,
		Mode:              mode,
		Delivery:          delivery,
		Host:              t.Host,
		GitHubEnvironment: ghEnv,
		Catalog:           cat,
		Schema:            sch,
		WarehouseID:       wh,
		Variables:         vars,
		RequirePlan:       delivery != DeliveryDirect,
		RequireTests:      delivery != DeliveryDirect,
	}
}

func defaultDeliveryFor(name, mode string) string {
	lower := strings.ToLower(name)
	if mode == "production" || isProdName(lower) {
		return DeliveryPRGated
	}
	if lower == "test" || lower == "qa" || lower == "staging" || lower == "stage" || lower == "uat" {
		return DeliveryGuardedDirect
	}
	return DeliveryDirect
}

func isProdName(name string) bool {
	l := strings.ToLower(strings.TrimSpace(name))
	return l == "prod" || l == "production" || strings.HasPrefix(l, "prod-") || strings.HasSuffix(l, "-prod")
}

func sortStageNames(names []string) {
	rank := func(s string) int {
		switch strings.ToLower(s) {
		case "local", "sandbox", "personal":
			return 0
		case "dev", "development":
			return 1
		case "test", "qa", "int", "integration":
			return 2
		case "stage", "staging", "uat", "preprod":
			return 3
		case "prod", "production":
			return 4
		default:
			return 5
		}
	}
	sort.Slice(names, func(i, j int) bool {
		ri, rj := rank(names[i]), rank(names[j])
		if ri != rj {
			return ri < rj
		}
		return names[i] < names[j]
	})
}

func titleLabel(name string) string {
	switch strings.ToLower(name) {
	case "dev":
		return "Development"
	case "test":
		return "Test / QA"
	case "qa":
		return "QA"
	case "uat":
		return "UAT"
	case "staging", "stage":
		return "Staging"
	case "prod", "production":
		return "Production"
	default:
		if name == "" {
			return "Stage"
		}
		return strings.ToUpper(name[:1]) + name[1:]
	}
}

// SubstituteVars replaces ${var.<key>} and ${bundle.target} tokens using the
// active stage's catalog, schema, warehouse, and custom variables.
func SubstituteVars(text string, stage StageConfig, bundleVars map[string]BundleVar) ResolvedText {
	lookup := map[string]string{
		"bundle.target": stage.Target,
	}
	if lookup["bundle.target"] == "" {
		lookup["bundle.target"] = stage.Name
	}
	for k, v := range bundleVars {
		if v.Default != "" {
			lookup["var."+k] = v.Default
		}
	}
	if stage.Catalog != "" {
		lookup["var.catalog"] = stage.Catalog
	}
	if stage.Schema != "" {
		lookup["var.schema"] = stage.Schema
	}
	if stage.WarehouseID != "" {
		lookup["var.warehouse_id"] = stage.WarehouseID
	}
	for k, v := range stage.Variables {
		lookup["var."+k] = v
	}

	seenSub := map[string]bool{}
	seenUnres := map[string]bool{}
	var subs []Substitution
	var unresolved []string

	out := varPattern.ReplaceAllStringFunc(text, func(match string) string {
		inner := match[2 : len(match)-1]
		if val, ok := lookup[inner]; ok && val != "" {
			if !seenSub[match] {
				seenSub[match] = true
				subs = append(subs, Substitution{Token: match, Value: val})
			}
			return val
		}
		if !seenUnres[match] {
			seenUnres[match] = true
			unresolved = append(unresolved, match)
		}
		return match
	})

	if subs == nil {
		subs = []Substitution{}
	}
	if unresolved == nil {
		unresolved = []string{}
	}
	return ResolvedText{
		Text:          out,
		Substitutions: subs,
		Unresolved:    unresolved,
	}
}

// ScaffoldProject creates a brand-new Databricks Asset Bundle project on disk.
func ScaffoldProject(req ScaffoldRequest) (string, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return "", errors.New("project name is required")
	}
	parent := strings.TrimSpace(req.ParentDir)
	if parent == "" {
		return "", errors.New("parent folder is required")
	}
	slug := Slug(name)
	root := filepath.Join(parent, slug)
	if st, err := os.Stat(root); err == nil && st.IsDir() {
		entries, _ := os.ReadDir(root)
		if len(entries) > 0 {
			return "", fmt.Errorf("folder %s already exists and is not empty", root)
		}
	}

	stages := req.Stages
	if len(stages) == 0 {
		stages = DefaultStages()
	}
	cfg := PipelineConfig{
		Version:       1,
		CIProvider:    "github-actions",
		DefaultBranch: req.DefaultBranch,
		RunnerLabel:   req.RunnerLabel,
		AuthMethod:    req.AuthMethod,
		Stages:        stages,
	}
	normalizePipeline(&cfg)

	for _, d := range []string{
		filepath.Join(root, "src", "notebooks"),
		filepath.Join(root, "src", "sql"),
		filepath.Join(root, "resources"),
	} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return "", fmt.Errorf("create project folder: %w", err)
		}
	}

	if err := SyncBundleFromPipeline(root, slug, cfg); err != nil {
		return "", err
	}
	if err := SavePipeline(root, cfg); err != nil {
		return "", err
	}

	nbContent := `# Databricks notebook source
# MAGIC %md
# MAGIC # ` + name + `
# MAGIC Starter notebook managed by Databricks Asset Bundles (` + "`databricks.yml`" + `).

# COMMAND ----------

catalog = dbutils.widgets.get("catalog") if "dbutils" in globals() else "${var.catalog}"
schema = dbutils.widgets.get("schema") if "dbutils" in globals() else "${var.schema}"
print(f"Running in {catalog}.{schema}")

# COMMAND ----------

# MAGIC %sql
# MAGIC SELECT current_catalog() AS catalog, current_schema() AS schema, current_timestamp() AS ran_at
`
	if err := writeFileAtomic(filepath.Join(root, "src", "notebooks", "explore.py"), []byte(nbContent)); err != nil {
		return "", err
	}

	sqlContent := `-- Environment-aware SQL query using DABs variables.
-- When run locally in dbx-desktop, ${var.catalog} and ${var.schema} resolve from your active stage.
SELECT
  '${bundle.target}' AS environment,
  '${var.catalog}' AS target_catalog,
  '${var.schema}' AS target_schema,
  current_timestamp() AS executed_at;
`
	if err := writeFileAtomic(filepath.Join(root, "src", "sql", "sample_query.sql"), []byte(sqlContent)); err != nil {
		return "", err
	}

	if req.IncludeSampleJob {
		job := JobResource{
			Key:               slug + "_job",
			FilePath:          "resources/main.job.yml",
			Name:              "[" + "${bundle.target}" + "] " + name + " Job",
			Description:       "Sample Lakeflow Job running the starter notebook.",
			MaxConcurrentRuns: 1,
			PauseStatus:       "PAUSED",
			Tasks: []JobTask{
				{
					TaskKey:        "run_notebook",
					Description:    "Execute starter notebook on serverless compute",
					Kind:           "notebook",
					Path:           "../src/notebooks/explore.py",
					EnvironmentKey: "default",
					Parameters: map[string]string{
						"catalog": "${var.catalog}",
						"schema":  "${var.schema}",
					},
				},
			},
			Tags: map[string]string{
				"project": slug,
			},
		}
		if err := SaveJob(root, job); err != nil {
			return "", err
		}
	}

	if req.IncludeSamplePipe {
		pipeSQL := `-- Lakeflow Declarative Pipeline starter table
CREATE OR REFRESH MATERIALIZED VIEW sample_summary AS
SELECT
  current_timestamp() AS refreshed_at,
  '${bundle.target}' AS environment;
`
		if err := writeFileAtomic(filepath.Join(root, "src", "sql", "pipeline_transform.sql"), []byte(pipeSQL)); err != nil {
			return "", err
		}
		pipe := PipelineResource{
			Key:        slug + "_pipeline",
			FilePath:   "resources/etl.pipeline.yml",
			Name:       "[${bundle.target}] " + name + " Pipeline",
			Catalog:    "${var.catalog}",
			Schema:     "${var.schema}",
			Serverless: true,
			Channel:    "CURRENT",
			Libraries: []PipelineLibrary{
				{Kind: "file", Path: "../src/sql/pipeline_transform.sql"},
			},
		}
		if err := SavePipelineResource(root, pipe); err != nil {
			return "", err
		}
	}

	gitignore := `.databricks/
__pycache__/
*.pyc
.venv/
.DS_Store
`
	if err := writeFileAtomic(filepath.Join(root, ".gitignore"), []byte(gitignore)); err != nil {
		return "", err
	}

	readme := fmt.Sprintf("# %s\n\nDatabricks Asset Bundle project managed locally with `dbx-desktop`.\n\n## Stages\n\n", name)
	for _, st := range cfg.Stages {
		readme += fmt.Sprintf("- **%s** (`%s`): `%s` (%s)\n", st.Label, st.Target, st.Delivery, st.Mode)
	}
	if err := writeFileAtomic(filepath.Join(root, "README.md"), []byte(readme)); err != nil {
		return "", err
	}

	if req.GenerateActions {
		wf := GenerateGitHubActions(name, cfg)
		wfPath := filepath.Join(root, filepath.FromSlash(WorkflowRelPath))
		if err := os.MkdirAll(filepath.Dir(wfPath), 0o755); err != nil {
			return "", err
		}
		if err := writeFileAtomic(wfPath, []byte(wf)); err != nil {
			return "", err
		}
	}

	return root, nil
}

// GraduateFile copies an existing scratchpad .sql or .py file into a new or
// existing project and optionally wires a starter Lakeflow Job task to it.
func GraduateFile(req GraduateRequest) (projectRoot string, destRelPath string, err error) {
	if strings.TrimSpace(req.SourcePath) == "" {
		return "", "", errors.New("source file path is required")
	}
	content, err := os.ReadFile(req.SourcePath)
	if err != nil {
		return "", "", fmt.Errorf("read source file: %w", err)
	}

	if req.CreateNew {
		projectRoot, err = ScaffoldProject(ScaffoldRequest{
			ParentDir:         req.ProjectDir,
			Name:              req.ProjectName,
			Stages:            req.Stages,
			IncludeSampleJob:  false,
			IncludeSamplePipe: false,
			GenerateActions:   req.GenerateAction,
			InitGit:           req.InitGit,
		})
		if err != nil {
			return "", "", err
		}
	} else {
		projectRoot, err = filepath.Abs(req.ProjectDir)
		if err != nil {
			return "", "", err
		}
		if st, err := os.Stat(projectRoot); err != nil || !st.IsDir() {
			return "", "", errors.New("target project folder does not exist")
		}
	}

	baseName := filepath.Base(req.SourcePath)
	subdir := filepath.Join("src", "notebooks")
	if req.Kind == "sql" || strings.EqualFold(filepath.Ext(baseName), ".sql") {
		subdir = filepath.Join("src", "sql")
	}
	destDir := filepath.Join(projectRoot, subdir)
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return "", "", err
	}
	destAbs := uniquePath(filepath.Join(destDir, baseName))
	if err := writeFileAtomic(destAbs, content); err != nil {
		return "", "", err
	}
	rel, _ := filepath.Rel(projectRoot, destAbs)
	destRelPath = filepath.ToSlash(rel)

	if req.AddJobTask {
		stem := strings.TrimSuffix(filepath.Base(destAbs), filepath.Ext(destAbs))
		key := Slug(stem) + "_job"
		taskKind := "notebook"
		if strings.EqualFold(filepath.Ext(destAbs), ".sql") {
			taskKind = "sql"
		}
		task := JobTask{
			TaskKey:        Slug(stem),
			Kind:           taskKind,
			Path:           "../" + destRelPath,
			EnvironmentKey: "default",
		}
		if taskKind == "sql" {
			task.WarehouseID = "${var.warehouse_id}"
		}
		job := JobResource{
			Key:               key,
			FilePath:          "resources/" + Slug(stem) + ".job.yml",
			Name:              "[${bundle.target}] " + stem,
			MaxConcurrentRuns: 1,
			PauseStatus:       "PAUSED",
			Tasks:             []JobTask{task},
		}
		_ = SaveJob(projectRoot, job)
	}

	return projectRoot, destRelPath, nil
}

func uniquePath(path string) string {
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return path
	}
	ext := filepath.Ext(path)
	stem := strings.TrimSuffix(path, ext)
	for i := 2; i < 1000; i++ {
		cand := fmt.Sprintf("%s_%d%s", stem, i, ext)
		if _, err := os.Stat(cand); errors.Is(err, os.ErrNotExist) {
			return cand
		}
	}
	return path
}

func stringifyScalar(v any) string {
	if v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return x
	default:
		return fmt.Sprintf("%v", x)
	}
}

func marshalYAML(v any) ([]byte, error) {
	var buf strings.Builder
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	if err := enc.Close(); err != nil {
		return nil, err
	}
	return []byte(buf.String()), nil
}

func writeFileAtomic(path string, content []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, content, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
