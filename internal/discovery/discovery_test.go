package discovery

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"dbx-desktop/internal/settings"
	"github.com/databricks/databricks-sdk-go/service/catalog"
)

type doer func(string, any, any) error

func (fn doer) Do(ctx context.Context, method, path string, headers map[string]string, query map[string]any, req, res any, visitors ...func(*http.Request) error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if method != "GET" || !strings.HasPrefix(path, "/api/2.1/unity-catalog/") {
		return errors.New("unexpected compute or write request")
	}
	return fn(path, req, res)
}

func TestFetch(t *testing.T) {
	meta := settings.WorkspaceMeta{Visibility: settings.VisibilityPrefs{HideSystemCatalogs: true, HiddenCatalogs: []string{"restricted"}}}
	prefs := settings.CatalogPrefs{Visible: []string{"main", "system", "restricted"}}
	api := doer(func(path string, req, res any) error {
		switch r := res.(type) {
		case *catalog.ListCatalogsResponse:
			for _, name := range []string{"main", "system", "Restricted", "other"} {
				r.Catalogs = append(r.Catalogs, catalog.CatalogInfo{Name: name})
			}
		case *catalog.ListSchemasResponse:
			r.NextPageToken = "more"
		case *catalog.ListTablesResponse:
			q := req.(catalog.ListTablesRequest)
			if q.OmitColumns || !q.IncludeBrowse || q.PageToken != "p2" || q.CatalogName != "main" || q.SchemaName != "new" || q.MaxResults != 50 {
				t.Fatalf("wrong table scope %+v", q)
			}
			r.Tables = []catalog.TableInfo{{Name: "activity", BrowseOnly: true, Columns: []catalog.ColumnInfo{{Name: "person_id", Comment: "customer"}}}}
		case *catalog.ListEntityTagAssignmentsResponse:
			r.TagAssignments = []catalog.EntityTagAssignment{{TagKey: "team", TagValue: "blue"}}
		default:
			t.Fatalf("unexpected request %s", path)
		}
		return nil
	})
	ctx := context.Background()
	page, err := Fetch(ctx, api, "1", Location{}, "", meta, prefs)
	if err != nil || strings.Join(page.Names, ",") != "main" || page.FetchedAt == 0 {
		t.Fatalf("catalog scope %+v %v", page, err)
	}
	if _, err = Fetch(ctx, nil, "1", Location{Catalog: "Restricted"}, "", meta, prefs); err == nil {
		t.Fatal("hidden catalog opened")
	}
	page, err = Fetch(ctx, api, "1", Location{Catalog: "main"}, "", meta, prefs)
	if err != nil || page.Next != "more" || len(page.Names) != 0 {
		t.Fatal("lost empty nonterminal page")
	}
	page, err = Fetch(ctx, api, "1", Location{Catalog: "main", Schema: "new"}, "p2", meta, prefs)
	if err != nil || len(page.Tables) != 1 || !page.Tables[0].BrowseOnly || page.Tables[0].Columns[0].Comment != "customer" {
		t.Fatalf("table page %+v %v", page, err)
	}
	page, err = Fetch(ctx, api, "1", page.Tables[0].Location, "", meta, prefs)
	if err != nil || page.Names[0] != "team = blue" {
		t.Fatalf("tags %+v %v", page, err)
	}
}

func TestStatement(t *testing.T) {
	table := Table{Location: Location{"sales data", "order", "select"}, ID: "v1", Columns: []Column{{Name: "a`b", Type: "decimal(12,2)"}, {Name: "text", Type: "string"}}}
	a := Analysis{Location: table.Location, TableID: "v1", Action: "preview"}
	stmt, err := Statement(table, a, 27)
	if err != nil || stmt != "SELECT * FROM `sales data`.`order`.`select`\nLIMIT 27" {
		t.Fatalf("%s %v", stmt, err)
	}
	if stmt, _ = Statement(table, a, 500); !strings.HasSuffix(stmt, "LIMIT 100") {
		t.Fatal(stmt)
	}
	a.Action = "profile"
	a.Columns = []string{"a`b", "text"}
	stmt, err = Statement(table, a, 1)
	if err != nil || !strings.Contains(stmt, "COUNT_IF(`a``b` IS NULL)") || !strings.Contains(stmt, "MAX(`a``b`)") || !strings.Contains(stmt, "COUNT(DISTINCT `text`)") || strings.Contains(stmt, "MIN(`text`)") || strings.Contains(stmt, "LIMIT") {
		t.Fatalf("profile %s %v", stmt, err)
	}
	table.BrowseOnly = true
	if _, err = Statement(table, a, 1); err == nil {
		t.Fatal("browse-only query allowed")
	}
	table.BrowseOnly = false
	a.Columns = []string{"not_present"}
	if _, err = Statement(table, a, 1); err == nil {
		t.Fatal("unknown column accepted")
	}
	a.Action = "preview"
	a.TableID = "other"
	if _, err = Statement(table, a, 1); err == nil {
		t.Fatal("replacement table accepted")
	}
}
