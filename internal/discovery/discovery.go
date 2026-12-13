// Package discovery projects Unity Catalog responses onto the subset of
// metadata used by Data Explorer. No locations, properties or view SQL cross
// the desktop bridge, and metadata requests never use SQL compute.
package discovery

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/sqlexec"
	"github.com/databricks/databricks-sdk-go/service/catalog"
)

type Identity struct {
	Profile     string `json:"profile"`
	User        string `json:"user"`
	WorkspaceID string `json:"workspaceId"`
}

type Location struct {
	Catalog string `json:"catalog"`
	Schema  string `json:"schema"`
	Table   string `json:"table"`
}

func (l Location) FullName() string { return l.Catalog + "." + l.Schema + "." + l.Table }

func (l Location) Validate(requireTable bool) error {
	if (requireTable && l.Table == "") || (l.Table != "" && l.Schema == "") || (l.Schema != "" && l.Catalog == "") {
		return errors.New("Choose a catalog, schema and table.")
	}
	for _, part := range []string{l.Catalog, l.Schema, l.Table} {
		if strings.ContainsAny(part, "./\\?#%\x00\r\n") {
			return errors.New("Unsupported Unity Catalog name.")
		}
	}
	return nil
}

func Visible(name string, meta settings.WorkspaceMeta, prefs settings.CatalogPrefs) bool {
	matches := func(s string) bool { return strings.EqualFold(name, s) }
	if meta.Visibility.HideSystemCatalogs && slices.ContainsFunc([]string{"system", "samples", "__databricks_internal"}, matches) {
		return false
	}
	return !slices.ContainsFunc(meta.Visibility.HiddenCatalogs, matches) &&
		(len(prefs.Visible) == 0 || slices.ContainsFunc(prefs.Visible, matches))
}

type Column struct {
	Name     string `json:"name"`
	Type     string `json:"type"`
	Comment  string `json:"comment"`
	Nullable bool   `json:"nullable"`
}

type Table struct {
	Location   Location `json:"location"`
	ID         string   `json:"id"`
	Owner      string   `json:"owner"`
	Kind       string   `json:"kind"`
	Comment    string   `json:"comment"`
	Columns    []Column `json:"columns"`
	Keys       []string `json:"keys"`
	UpdatedAt  int64    `json:"updatedAt"`
	BrowseOnly bool     `json:"browseOnly"`
	Policy     bool     `json:"policy"`
}

func Describe(t catalog.TableInfo) Table {
	out := Table{Location: Location{t.CatalogName, t.SchemaName, t.Name}, ID: t.TableId, Owner: t.Owner, Kind: string(t.TableType), Comment: t.Comment, UpdatedAt: t.UpdatedAt, BrowseOnly: t.BrowseOnly}
	out.Policy = t.RowFilter != nil
	for _, col := range t.Columns {
		out.Policy = out.Policy || col.Mask != nil
		typ := col.TypeText
		if typ == "" {
			typ = string(col.TypeName)
		}
		out.Columns = append(out.Columns, Column{col.Name, typ, col.Comment, col.Nullable})
	}
	for _, key := range t.TableConstraints {
		if pk := key.PrimaryKeyConstraint; pk != nil {
			out.Keys = append(out.Keys, "Primary key ("+strings.Join(pk.ChildColumns, ", ")+")")
		}
		if fk := key.ForeignKeyConstraint; fk != nil {
			out.Keys = append(out.Keys, "Foreign key ("+strings.Join(fk.ChildColumns, ", ")+") → "+fk.ParentTable+" ("+strings.Join(fk.ParentColumns, ", ")+")")
		}
	}
	return out
}

type Page struct {
	Names     []string `json:"names"`
	Tables    []Table  `json:"tables"`
	Next      string   `json:"next"`
	FetchedAt int64    `json:"fetchedAt"`
}

// Fetch one server page, even when there are zero items and a next token.
// SDK ListAll and iterators both hide page boundaries needed for progress,
// targeted retries and cancellation.
func Fetch(ctx context.Context, api sqlexec.Doer, workspaceID string, scope Location, token string, meta settings.WorkspaceMeta, prefs settings.CatalogPrefs) (Page, error) {
	var page Page
	if err := scope.Validate(false); err != nil {
		return page, err
	}
	if scope.Catalog != "" && !Visible(scope.Catalog, meta, prefs) {
		return page, errors.New("This catalog is hidden in workspace settings.")
	}
	headers := map[string]string{"Accept": "application/json"}
	if workspaceID != "" {
		headers["X-Databricks-Workspace-Id"] = workspaceID
	}
	get := func(path string, req, res any) error {
		return api.Do(ctx, http.MethodGet, "/api/2.1/unity-catalog/"+path, headers, map[string]any{}, req, res)
	}
	switch {
	case scope.Catalog == "":
		var r catalog.ListCatalogsResponse
		if err := get("catalogs", catalog.ListCatalogsRequest{MaxResults: 100, PageToken: token, IncludeBrowse: true}, &r); err != nil {
			return page, err
		}
		for _, c := range r.Catalogs {
			if c.Name != "" && Visible(c.Name, meta, prefs) {
				page.Names = append(page.Names, c.Name)
			}
		}
		page.Next = r.NextPageToken
	case scope.Schema == "":
		var r catalog.ListSchemasResponse
		if err := get("schemas", catalog.ListSchemasRequest{CatalogName: scope.Catalog, MaxResults: 100, PageToken: token, IncludeBrowse: true}, &r); err != nil {
			return page, err
		}
		for _, s := range r.Schemas {
			if s.Name != "" {
				page.Names = append(page.Names, s.Name)
			}
		}
		page.Next = r.NextPageToken
	case scope.Table == "":
		var r catalog.ListTablesResponse
		if err := get("tables", catalog.ListTablesRequest{CatalogName: scope.Catalog, SchemaName: scope.Schema, MaxResults: 50, PageToken: token, IncludeBrowse: true, OmitProperties: true}, &r); err != nil {
			return page, err
		}
		for _, t := range r.Tables {
			if t.CatalogName != "" && t.CatalogName != scope.Catalog || t.SchemaName != "" && t.SchemaName != scope.Schema {
				return Page{}, errors.New("Unexpected table scope. Refresh metadata.")
			}
			t.CatalogName, t.SchemaName = scope.Catalog, scope.Schema
			if t.Name != "" {
				page.Tables = append(page.Tables, Describe(t))
			}
		}
		page.Next = r.NextPageToken
	default:
		var r catalog.ListEntityTagAssignmentsResponse
		if err := get("entity-tag-assignments/tables/"+scope.FullName()+"/tags", catalog.ListEntityTagAssignmentsRequest{EntityType: "tables", EntityName: scope.FullName(), MaxResults: 50, PageToken: token}, &r); err != nil {
			return page, err
		}
		for _, tag := range r.TagAssignments {
			label := tag.TagKey
			if tag.TagValue != "" {
				label += " = " + tag.TagValue
			}
			page.Names = append(page.Names, label)
		}
		page.Next = r.NextPageToken
	}
	if token != "" && page.Next == token {
		return Page{}, errors.New("The server repeated its page token. Narrow the search and retry.")
	}
	page.FetchedAt = time.Now().UnixMilli()
	return page, nil
}

func quote(name string) string { return "`" + strings.ReplaceAll(name, "`", "``") + "`" }

type Analysis struct {
	Location Location `json:"location"`
	TableID  string   `json:"tableId"`
	Action   string   `json:"action"`
	Columns  []string `json:"columns"`
}

func Statement(t Table, a Analysis, cap int) (string, error) {
	if err := a.Location.Validate(true); err != nil {
		return "", err
	}
	if t.Location != a.Location || t.ID != a.TableID {
		return "", errors.New("The table changed. Refresh its details before running.")
	}
	if t.BrowseOnly {
		return "", errors.New("Browse-only access. Ask the owner for SELECT access to query this table.")
	}
	full := quote(t.Location.Catalog) + "." + quote(t.Location.Schema) + "." + quote(t.Location.Table)
	if a.Action == "preview" {
		if cap <= 0 || cap > 100 {
			cap = 100
		}
		return fmt.Sprintf("SELECT * FROM %s\nLIMIT %d", full, cap), nil
	}
	if a.Action != "profile" || len(a.Columns) == 0 || len(a.Columns) > 20 {
		return "", errors.New("Select between 1 and 20 columns to profile.")
	}
	fields := []string{"COUNT(*) AS row_count"}
	seen := map[string]bool{}
	for _, name := range a.Columns {
		idx := slices.IndexFunc(t.Columns, func(c Column) bool { return c.Name == name })
		if idx < 0 || seen[name] {
			return "", errors.New("The selected columns changed. Check the table metadata.")
		}
		seen[name] = true
		field := quote(name)
		fields = append(fields, "COUNT_IF("+field+" IS NULL) AS "+quote(name+" · nulls"))
		base, _, _ := strings.Cut(strings.ToUpper(t.Columns[idx].Type), "(")
		switch base {
		case "TINYINT", "SMALLINT", "INT", "INTEGER", "BIGINT", "BYTE", "SHORT", "LONG", "FLOAT", "DOUBLE", "DECIMAL", "NUMERIC", "DATE", "TIMESTAMP", "TIMESTAMP_NTZ", "TIMESTAMP_LTZ":
			fields = append(fields, "MIN("+field+") AS "+quote(name+" · min"), "MAX("+field+") AS "+quote(name+" · max"))
		case "STRING", "VARCHAR", "CHAR", "BOOLEAN", "BINARY":
		default:
			return "", fmt.Errorf("Distinct counts are unavailable for %s. Choose a scalar column.", name)
		}
		fields = append(fields, "COUNT(DISTINCT "+field+") AS "+quote(name+" · distinct"))
	}
	return "SELECT\n  " + strings.Join(fields, ",\n  ") + "\nFROM " + full, nil
}
