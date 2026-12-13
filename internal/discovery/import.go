package discovery

import (
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"

	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/volumes"
)

type ImportField struct {
	Source string `json:"source"`
	Name   string `json:"name"`
	Type   string `json:"type"`
}

type Import struct {
	Action      string        `json:"action"`
	Path        string        `json:"path"`
	Header      bool          `json:"header"`
	Delimiter   string        `json:"delimiter"`
	Quote       string        `json:"quote"`
	Encoding    string        `json:"encoding"`
	Fields      []ImportField `json:"fields"`
	Destination Location      `json:"destination"`
	WarehouseID string        `json:"warehouseId"`
}

func ImportSource(file string) (volumes.Parts, string, error) {
	parts, err := volumes.ParsePath(file)
	format := strings.TrimPrefix(strings.ToLower(path.Ext(file)), ".")
	if err != nil || parts.IsRoot() || parts.Path != file || !slices.Contains([]string{"csv", "json", "parquet"}, format) ||
		strings.ContainsAny(file, "*?[]{}\\\x00\r\n'#%") {
		return parts, "", errors.New("Choose a single CSV, JSON or Parquet file under /Volumes without wildcards or special path characters.")
	}
	return parts, format, nil
}

func ImportPolicy(id Identity, meta settings.WorkspaceMeta, write bool, confirmed bool, typed string) error {
	if id.WorkspaceID == "" || id.Profile == "" || id.User == "" {
		return errors.New("A verified workspace and user are required.")
	}
	for _, view := range []string{"data", "volumes", "sql"} {
		if slices.Contains(meta.Visibility.HiddenViews, view) {
			return errors.New("Data Explorer, Volumes and SQL must be visible to import.")
		}
	}
	if write && (meta.Security.ReadOnly || meta.Security.Level == "read-only") {
		return errors.New("Read-only workspaces cannot upload files or create tables.")
	}
	if write && (!confirmed || (meta.Prod || meta.Security.Level == "strict" || meta.Security.ConfirmDestructive == "type-name") && typed != id.Profile) {
		return errors.New("Confirm this change for the selected workspace.")
	}
	return nil
}

// ImportSQL never interpolates free-form types, options, or SQL. Read CSV
// fields as strings first, so identifiers keep their leading zeroes even
// when other fields are explicitly converted.
func ImportSQL(in Import, ticket string, limit int) (string, error) {
	_, format, err := ImportSource(in.Path)
	if err != nil {
		return "", err
	}
	args := []string{"'" + in.Path + "'", "format => '" + format + "'"}
	if format == "csv" {
		if !slices.Contains([]string{",", ";", "|", "\t"}, in.Delimiter) || !slices.Contains([]string{"\"", "'", ""}, in.Quote) ||
			!slices.Contains([]string{"UTF-8", "ISO-8859-1", "UTF-16"}, in.Encoding) {
			return "", errors.New("Unsupported CSV parsing option.")
		}
		args = append(args, fmt.Sprintf("header => %t", in.Header), "delimiter => '"+in.Delimiter+"'", "quote => '"+strings.ReplaceAll(in.Quote, "'", "''")+"'", "encoding => '"+in.Encoding+"'", "inferColumnTypes => false")
	}
	if format != "parquet" {
		args = append(args, "mode => 'FAILFAST'")
	}
	from := "\nFROM read_files(\n  " + strings.Join(args, ",\n  ") + "\n)"
	if in.Action == "inspect" {
		if limit <= 0 || limit > 50 {
			limit = 50
		}
		return fmt.Sprintf("SELECT *%s\nLIMIT %d", from, limit), nil
	}
	if in.Action != "create" || len(in.Fields) == 0 || len(in.Fields) > 1000 || ticket == "" || strings.ContainsAny(ticket, "'\\") {
		return "", errors.New("Inspect a file and choose its columns first.")
	}
	l := in.Destination
	if err := l.Validate(true); err != nil {
		return "", err
	}
	fields := []string{}
	seen := map[string]bool{}
	for _, f := range in.Fields {
		name := strings.ToLower(strings.TrimSpace(f.Name))
		if name == "" || f.Source == "" || strings.TrimSpace(f.Name) != f.Name || strings.ContainsAny(f.Name, ",;{}()\r\n\t=\x00") || seen[name] {
			return "", errors.New("Use unique, non-empty Delta column names without reserved characters.")
		}
		seen[name] = true
		expr := quote(f.Source)
		if f.Type != "" {
			if !slices.Contains([]string{"STRING", "BIGINT", "DOUBLE", "BOOLEAN", "DATE", "TIMESTAMP"}, f.Type) {
				return "", errors.New("Unsupported type override.")
			}
			cast := "TRY_CAST(" + expr + " AS " + f.Type + ")"
			expr = "CASE WHEN " + expr + " IS NOT NULL AND " + cast + " IS NULL THEN raise_error('Import conversion failed for column " + fmt.Sprint(len(fields)+1) + "') ELSE " + cast + " END"
		}
		fields = append(fields, expr+" AS "+quote(f.Name))
	}
	target := quote(l.Catalog) + "." + quote(l.Schema) + "." + quote(l.Table)
	return "CREATE TABLE " + target + " USING DELTA\nTBLPROPERTIES ('dbxDesktop.importId' = '" + ticket + "')\nAS SELECT\n  " + strings.Join(fields, ",\n  ") + from, nil
}
