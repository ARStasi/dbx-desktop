package main

import (
	"context"
	"dbx-desktop/internal/discovery"
	"dbx-desktop/internal/settings"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestEvidenceIsolationAndGrantCoverage(t *testing.T) {
	var statements atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/databricks-config":
			fmt.Fprint(w, `{}`)
		case "/api/2.0/preview/scim/v2/Me":
			fmt.Fprint(w, `{"userName":"reader","groups":[{"display":"team"}]}`)
		case "/api/2.1/unity-catalog/current-metastore-assignment":
			fmt.Fprint(w, `{"workspace_id":11,"metastore_id":"metro"}`)
		case "/api/2.1/unity-catalog/catalogs/main":
			fmt.Fprint(w, `{"name":"main","owner":"reader"}`)
		case "/api/2.1/unity-catalog/schemas/main.a", "/api/2.1/unity-catalog/effective-permissions/schema/main.a", "/api/2.1/unity-catalog/tables/main.b.restricted":
			w.WriteHeader(403)
			fmt.Fprint(w, `{"error_code":"PERMISSION_DENIED","message":"no access"}`)
		case "/api/2.1/unity-catalog/tables/main.a.facts":
			fmt.Fprint(w, `{"catalog_name":"main","schema_name":"a","name":"facts","table_id":"T","owner":"reader","row_filter":{"function_name":"policy"}}`)
		case "/api/2.1/unity-catalog/tables/main.a.visible":
			fmt.Fprint(w, `{"catalog_name":"main","schema_name":"a","name":"visible","table_id":"V","owner":"owner"}`)
		case "/api/2.1/unity-catalog/effective-permissions/catalog/main":
			fmt.Fprint(w, `{"privilege_assignments":[{"principal":"team","privileges":[{"privilege":"USE_CATALOG"}]}]}`)
		case "/api/2.1/unity-catalog/effective-permissions/table/main.a.facts":
			if r.URL.Query().Get("page_token") == "" {
				fmt.Fprint(w, `{"next_page_token":"next"}`)
				return
			}
			fmt.Fprint(w, `{"privilege_assignments":[{"principal":"team","privileges":[{"privilege":"SELECT","inherited_from_name":"main.a"}]}]}`)
		case "/api/2.0/sql/warehouses/test":
			fmt.Fprint(w, `{"id":"test","state":"RUNNING"}`)
		case "/api/2.0/sql/statements":
			statements.Add(1)
			fmt.Fprint(w, `{"status":{"state":"SUCCEEDED"},"result":{"data_array":[["main.a.facts","main.b.restricted","JOB","100","200","123"],["main.a.facts","hidden.a.table","JOB","300","400","123"],["main.a.facts","main.a.visible",null,null,null,"123"]]}}`)
		default:
			t.Errorf("unplanned request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	cfg := filepath.Join(dir, "config")
	if err := os.WriteFile(cfg, []byte("[dev]\nhost = "+server.URL+"\ntoken = fixture\n"), 0600); err != nil {
		t.Fatal(err)
	}
	s := &WorkspaceService{cfgPath: cfg, store: settings.New(filepath.Join(dir, "settings")), pool: newClientPool(cfg, func() string { return "" })}
	if err := s.store.SetMeta("dev", settings.WorkspaceMeta{Visibility: settings.VisibilityPrefs{HiddenCatalogs: []string{"hidden"}}}); err != nil {
		t.Fatal(err)
	}
	if info, err := s.Connect("dev"); err != nil || info.Status != "connected" {
		t.Fatal(info, err)
	}
	ctx := context.Background()
	id := discovery.Identity{Profile: "dev", User: "reader", WorkspaceID: "11"}
	loc := discovery.Location{Catalog: "main", Schema: "a", Table: "facts"}
	report, err := s.VisibleGrants(ctx, id, loc)
	if err != nil || !report.Policy || len(report.Scopes) != 3 || !report.Scopes[0].Authoritative || report.Scopes[1].Complete || report.Scopes[1].Owner != "" || len(report.Scopes[2].Grants) != 1 || report.Scopes[2].Grants[0].InheritedFrom != "main.a" {
		t.Fatal(report, err)
	}
	member, err := s.PrincipalGroups(ctx, id, "user", "reader")
	if err != nil || len(member.Groups) != 1 || member.Groups[0] != "team" || !member.Complete {
		t.Fatal(member, err)
	}
	now := time.Now().UTC()
	q := discovery.EvidenceRequest{Identity: id, Location: loc, TableID: "T", Metastore: "metro", Kind: "lineage", From: now.AddDate(0, 0, -7).Format(time.DateOnly), Until: now.Format(time.DateOnly)}
	a := DataApproval{WarehouseID: "test"}
	if _, err := s.ReadEvidence(ctx, q, a); err == nil {
		t.Fatal("unapproved statement")
	}
	a.ReviewedSQL, err = s.EvidencePlan(q)
	if err != nil {
		t.Fatal(err)
	}
	other := q
	other.Metastore = "wrong"
	if _, err := s.ReadEvidence(ctx, other, a); err == nil || statements.Load() != 0 {
		t.Fatal("workspace mismatch reached compute")
	}
	page, err := s.ReadEvidence(ctx, q, a)
	if err != nil || !page.Partial || len(page.Observations) != 1 || page.Observations[0].Owner != "owner" || statements.Load() != 1 {
		t.Fatal(page, err)
	}
	raw, _ := json.Marshal(page)
	if strings.Contains(string(raw), "hidden") || strings.Contains(string(raw), "restricted") || strings.Contains(string(raw), "JOB") {
		t.Fatal(string(raw))
	}
}
