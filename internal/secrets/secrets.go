// Package secrets provides pure helpers for Unity Catalog secrets:
// three-level identifier validation, notebook/local code snippets,
// Unity Catalog GRANT SQL builders, and Git-safe project secret manifests
// (.dbx-desktop/secrets.json) that store only references, never values.
package secrets

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const (
	// ManifestRelPath is the Git-safe manifest stored inside a project repo.
	// It maps logical names / environment variables to Unity Catalog secret
	// references and NEVER stores secret values.
	ManifestRelPath = ".dbx-desktop/secrets.json"
	ManifestVersion = 1
)

// Standard Unity Catalog privilege names for secrets and parent containers.
const (
	PrivReadSecret   = "READ_SECRET"
	PrivWriteSecret  = "WRITE_SECRET"
	PrivCreateSecret = "CREATE_SECRET"
	PrivManage       = "MANAGE"
	PrivReadMetadata = "READ_METADATA"
	PrivUseCatalog   = "USE_CATALOG"
	PrivUseSchema    = "USE_SCHEMA"
)

// ManifestEntry declares one UC secret dependency for a local project.
// Catalog, Schema, and Name may contain stage template tokens such as
// ${var.catalog}, ${var.schema}, or ${stage.catalog} / ${stage.schema}.
type ManifestEntry struct {
	EnvVar      string `json:"envVar"`
	Catalog     string `json:"catalog"`
	Schema      string `json:"schema"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Required    bool   `json:"required,omitempty"`
}

// Manifest is stored at .dbx-desktop/secrets.json inside a project repository.
// It contains only secret references so teammates with UC access can share
// local configuration without passing .env files.
type Manifest struct {
	Version int             `json:"version"`
	Entries []ManifestEntry `json:"entries"`
}

// ResolvedEntry is a ManifestEntry with stage variables substituted.
type ResolvedEntry struct {
	ManifestEntry
	ResolvedCatalog  string `json:"resolvedCatalog"`
	ResolvedSchema   string `json:"resolvedSchema"`
	ResolvedName     string `json:"resolvedName"`
	ResolvedFullName string `json:"resolvedFullName"`
}

var (
	identDisallowed = regexp.MustCompile(`[\x00-\x1f./\\` + "`" + `]`)
	nonWordRe       = regexp.MustCompile(`[^A-Za-z0-9_]+`)
	varTokenRe      = regexp.MustCompile(`\$\{([A-Za-z0-9_.-]+)\}`)
)

// ValidatePart checks a single UC identifier segment (catalog, schema, or secret name).
func ValidatePart(kind, s string) error {
	s = strings.TrimSpace(s)
	if s == "" {
		return fmt.Errorf("%s name is required", kind)
	}
	if len(s) > 255 {
		return fmt.Errorf("%s name must be 255 characters or fewer", kind)
	}
	if identDisallowed.MatchString(s) {
		return fmt.Errorf("%s name %q cannot contain dots, slashes, backticks, or control characters", kind, s)
	}
	return nil
}

// FullName validates and joins catalog, schema, and secret name into catalog.schema.name.
func FullName(catalogName, schemaName, name string) (string, error) {
	c := strings.TrimSpace(catalogName)
	s := strings.TrimSpace(schemaName)
	n := strings.TrimSpace(name)
	if err := ValidatePart("catalog", c); err != nil {
		return "", err
	}
	if err := ValidatePart("schema", s); err != nil {
		return "", err
	}
	if err := ValidatePart("secret", n); err != nil {
		return "", err
	}
	return c + "." + s + "." + n, nil
}

// SplitFullName parses a three-level catalog.schema.secret name.
func SplitFullName(full string) (catalogName, schemaName, name string, err error) {
	parts := strings.Split(strings.TrimSpace(full), ".")
	if len(parts) != 3 {
		return "", "", "", fmt.Errorf("secret name %q must be in catalog.schema.secret format", full)
	}
	if _, err := FullName(parts[0], parts[1], parts[2]); err != nil {
		return "", "", "", err
	}
	return strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1]), strings.TrimSpace(parts[2]), nil
}

// SuggestedVarName turns a secret name like "openai-api-key" into a valid Python variable name.
func SuggestedVarName(secretName string) string {
	s := strings.TrimSpace(secretName)
	s = nonWordRe.ReplaceAllString(s, "_")
	s = strings.Trim(s, "_")
	s = strings.ToLower(s)
	if s == "" {
		return "secret_value"
	}
	if s[0] >= '0' && s[0] <= '9' {
		s = "secret_" + s
	}
	return s
}

// SuggestedEnvVarName turns a secret name into an UPPER_SNAKE_CASE environment variable name.
func SuggestedEnvVarName(secretName string) string {
	return strings.ToUpper(SuggestedVarName(secretName))
}

func pyQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func sqlIdent(s string) string {
	return "`" + strings.ReplaceAll(s, "`", "``") + "`"
}

// PythonDbutilsSnippet returns the canonical Databricks notebook snippet for reading a UC secret.
// Works natively on DBR 17.3+ / Serverless v4+ and locally in dbx-desktop serverless notebooks.
func PythonDbutilsSnippet(catalogName, schemaName, secretName, varName string) string {
	call := fmt.Sprintf(
		"dbutils.secrets.get(catalog=%s, schema=%s, key=%s)",
		pyQuote(catalogName),
		pyQuote(schemaName),
		pyQuote(secretName),
	)
	v := strings.TrimSpace(varName)
	if v == "" {
		return call
	}
	return fmt.Sprintf("%s = %s", v, call)
}

// PythonLocalSDKSnippet returns a self-contained Python snippet that pulls a UC secret directly
// using the developer's authenticated Databricks CLI/OAuth profile (no .env files required).
func PythonLocalSDKSnippet(catalogName, schemaName, secretName, profile, varName string) string {
	full := catalogName + "." + schemaName + "." + secretName
	v := strings.TrimSpace(varName)
	if v == "" {
		v = SuggestedVarName(secretName)
	}
	clientInit := "WorkspaceClient()"
	if p := strings.TrimSpace(profile); p != "" && p != "DEFAULT" {
		clientInit = fmt.Sprintf("WorkspaceClient(profile=%s)", pyQuote(p))
	}
	return strings.Join([]string{
		"from databricks.sdk import WorkspaceClient",
		"",
		fmt.Sprintf("w = %s", clientInit),
		fmt.Sprintf(
			"%s = w.api_client.do(\"GET\", f\"/api/2.1/unity-catalog/secrets/%s\", query={\"include_value\": \"true\"})[\"effective_value\"]",
			v,
			full,
		),
	}, "\n")
}

// SQLGrantStatements returns Unity Catalog GRANT SQL statements for sharing a secret with a principal.
func SQLGrantStatements(catalogName, schemaName, secretName, principal string, privileges []string, includeParentUse bool) string {
	p := strings.TrimSpace(principal)
	if p == "" {
		p = "team-group-or-user@company.com"
	}
	privs := normalizePrivileges(privileges)
	if len(privs) == 0 {
		privs = []string{PrivReadSecret}
	}
	var lines []string
	if includeParentUse {
		lines = append(lines,
			fmt.Sprintf("GRANT USE CATALOG ON CATALOG %s TO %s;", sqlIdent(catalogName), sqlIdent(p)),
			fmt.Sprintf("GRANT USE SCHEMA ON SCHEMA %s.%s TO %s;", sqlIdent(catalogName), sqlIdent(schemaName), sqlIdent(p)),
		)
	}
	if secretName == "" {
		lines = append(lines, fmt.Sprintf(
			"GRANT %s ON SCHEMA %s.%s TO %s;",
			strings.Join(privs, ", "),
			sqlIdent(catalogName),
			sqlIdent(schemaName),
			sqlIdent(p),
		))
	} else {
		lines = append(lines, fmt.Sprintf(
			"GRANT %s ON SECRET %s.%s.%s TO %s;",
			strings.Join(privs, ", "),
			sqlIdent(catalogName),
			sqlIdent(schemaName),
			sqlIdent(secretName),
			sqlIdent(p),
		))
	}
	return strings.Join(lines, "\n")
}

func normalizePrivileges(privs []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, raw := range privs {
		p := strings.ToUpper(strings.TrimSpace(raw))
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
	}
	return out
}

// LoadManifest reads .dbx-desktop/secrets.json from projectDir. Missing files return an empty manifest.
func LoadManifest(projectDir string) (Manifest, error) {
	m := Manifest{Version: ManifestVersion, Entries: []ManifestEntry{}}
	if strings.TrimSpace(projectDir) == "" {
		return m, errors.New("project path is required")
	}
	p := filepath.Join(projectDir, filepath.FromSlash(ManifestRelPath))
	b, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return m, nil
	}
	if err != nil {
		return m, fmt.Errorf("read secrets manifest: %w", err)
	}
	if err := json.Unmarshal(b, &m); err != nil {
		return m, fmt.Errorf("parse %s: %w", ManifestRelPath, err)
	}
	if m.Version == 0 {
		m.Version = ManifestVersion
	}
	if m.Entries == nil {
		m.Entries = []ManifestEntry{}
	}
	return m, nil
}

// SaveManifest writes .dbx-desktop/secrets.json (references only, never values).
func SaveManifest(projectDir string, entries []ManifestEntry) (Manifest, error) {
	if strings.TrimSpace(projectDir) == "" {
		return Manifest{}, errors.New("project path is required")
	}
	cleaned := make([]ManifestEntry, 0, len(entries))
	seen := map[string]bool{}
	for _, e := range entries {
		env := strings.TrimSpace(e.EnvVar)
		cat := strings.TrimSpace(e.Catalog)
		sch := strings.TrimSpace(e.Schema)
		name := strings.TrimSpace(e.Name)
		if name == "" {
			return Manifest{}, errors.New("secret name is required for every manifest entry")
		}
		if cat == "" || sch == "" {
			return Manifest{}, fmt.Errorf("catalog and schema are required for secret %q", name)
		}
		if env == "" {
			env = SuggestedEnvVarName(name)
		}
		key := strings.ToUpper(env)
		if seen[key] {
			return Manifest{}, fmt.Errorf("duplicate environment variable %q in secrets manifest", env)
		}
		seen[key] = true
		cleaned = append(cleaned, ManifestEntry{
			EnvVar:      env,
			Catalog:     cat,
			Schema:      sch,
			Name:        name,
			Description: strings.TrimSpace(e.Description),
			Required:    e.Required,
		})
	}
	sort.Slice(cleaned, func(i, j int) bool {
		return strings.ToLower(cleaned[i].EnvVar) < strings.ToLower(cleaned[j].EnvVar)
	})
	m := Manifest{Version: ManifestVersion, Entries: cleaned}
	p := filepath.Join(projectDir, filepath.FromSlash(ManifestRelPath))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return Manifest{}, fmt.Errorf("create .dbx-desktop folder: %w", err)
	}
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return Manifest{}, err
	}
	b = append(b, '\n')
	if err := os.WriteFile(p, b, 0o644); err != nil {
		return Manifest{}, fmt.Errorf("write %s: %w", ManifestRelPath, err)
	}
	return m, nil
}

// Substitute replaces ${var.foo}, ${stage.catalog}, ${catalog}, etc. using vars.
func Substitute(raw string, vars map[string]string) string {
	if raw == "" || len(vars) == 0 {
		return raw
	}
	return varTokenRe.ReplaceAllStringFunc(raw, func(match string) string {
		sub := varTokenRe.FindStringSubmatch(match)
		if len(sub) != 2 {
			return match
		}
		k := sub[1]
		if v, ok := vars[k]; ok && v != "" {
			return v
		}
		if strings.HasPrefix(k, "var.") {
			if v, ok := vars[strings.TrimPrefix(k, "var.")]; ok && v != "" {
				return v
			}
		}
		return match
	})
}

// ResolveManifest resolves template variables in all manifest entries for a target stage.
func ResolveManifest(m Manifest, vars map[string]string) []ResolvedEntry {
	out := make([]ResolvedEntry, 0, len(m.Entries))
	for _, e := range m.Entries {
		rc := strings.TrimSpace(Substitute(e.Catalog, vars))
		rs := strings.TrimSpace(Substitute(e.Schema, vars))
		rn := strings.TrimSpace(Substitute(e.Name, vars))
		full := ""
		if rc != "" && rs != "" && rn != "" {
			full = rc + "." + rs + "." + rn
		}
		out = append(out, ResolvedEntry{
			ManifestEntry:    e,
			ResolvedCatalog:  rc,
			ResolvedSchema:   rs,
			ResolvedName:     rn,
			ResolvedFullName: full,
		})
	}
	return out
}

// LocalPythonLoaderSnippet generates a reusable Python helper teams can drop into local code
// to hydrate os.environ (or return a dict) directly from Unity Catalog secrets with no .env files.
func LocalPythonLoaderSnippet(profile string, entries []ResolvedEntry) string {
	var b strings.Builder
	b.WriteString("import os\n")
	b.WriteString("from urllib.parse import quote\n")
	b.WriteString("from databricks.sdk import WorkspaceClient\n\n")
	b.WriteString("UC_SECRETS = {\n")
	for _, e := range entries {
		if e.EnvVar == "" || e.ResolvedFullName == "" {
			continue
		}
		fmt.Fprintf(&b, "    %s: %s,\n", pyQuote(e.EnvVar), pyQuote(e.ResolvedFullName))
	}
	b.WriteString("}\n\n")
	defaultProf := ""
	if p := strings.TrimSpace(profile); p != "" && p != "DEFAULT" {
		defaultProf = p
	}
	fmt.Fprintf(&b, "def load_uc_secrets(profile: str | None = %s) -> dict[str, str]:\n", pyDefaultOpt(defaultProf))
	b.WriteString("    \"\"\"Load project secrets from Unity Catalog into memory using your Databricks login.\"\"\"\n")
	b.WriteString("    w = WorkspaceClient(profile=profile) if profile else WorkspaceClient()\n")
	b.WriteString("    loaded = {}\n")
	b.WriteString("    for env_var, full_name in UC_SECRETS.items():\n")
	b.WriteString("        if env_var in os.environ:\n")
	b.WriteString("            loaded[env_var] = os.environ[env_var]\n")
	b.WriteString("            continue\n")
	b.WriteString("        path = f\"/api/2.1/unity-catalog/secrets/{quote(full_name, safe='')}\"\n")
	b.WriteString("        res = w.api_client.do(\"GET\", path, query={\"include_value\": \"true\"})\n")
	b.WriteString("        val = res.get(\"effective_value\", \"\")\n")
	b.WriteString("        os.environ[env_var] = val\n")
	b.WriteString("        loaded[env_var] = val\n")
	b.WriteString("    return loaded\n")
	return b.String()
}

func pyDefaultOpt(s string) string {
	if s == "" {
		return "None"
	}
	return pyQuote(s)
}

// LocalShellSnippet generates a shell command that loads UC secrets into the current terminal
// session's environment variables using the developer's Databricks CLI OAuth login (no .env on disk).
func LocalShellSnippet(shellKind, profile string, entries []ResolvedEntry) string {
	profFlag := ""
	if p := strings.TrimSpace(profile); p != "" && p != "DEFAULT" {
		if shellKind == "powershell" {
			profFlag = fmt.Sprintf(" --profile %s", p)
		} else {
			profFlag = fmt.Sprintf(" --profile %q", p)
		}
	}
	var lines []string
	if shellKind == "powershell" {
		lines = append(lines, "# Load Unity Catalog secrets into this PowerShell session (never written to disk)")
		for _, e := range entries {
			if e.EnvVar == "" || e.ResolvedFullName == "" {
				continue
			}
			lines = append(lines, fmt.Sprintf(
				"$env:%s = (databricks api get \"/api/2.1/unity-catalog/secrets/%s?include_value=true\"%s | ConvertFrom-Json).effective_value",
				e.EnvVar,
				e.ResolvedFullName,
				profFlag,
			))
		}
		return strings.Join(lines, "\n")
	}
	lines = append(lines, "# Load Unity Catalog secrets into this shell session (never written to disk)")
	for _, e := range entries {
		if e.EnvVar == "" || e.ResolvedFullName == "" {
			continue
		}
		lines = append(lines, fmt.Sprintf(
			"export %s=\"$(databricks api get \"/api/2.1/unity-catalog/secrets/%s?include_value=true\"%s | python3 -c 'import json,sys; print(json.load(sys.stdin)[\"effective_value\"], end=\"\")')\"",
			e.EnvVar,
			e.ResolvedFullName,
			profFlag,
		))
	}
	return strings.Join(lines, "\n")
}
