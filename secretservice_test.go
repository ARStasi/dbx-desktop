package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"dbx-desktop/internal/secrets"
	"dbx-desktop/internal/settings"
)

func newMockSecretService(t *testing.T, handler http.Handler) (*SecretService, string) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, ".databrickscfg")
	cfgContent := "[test]\nhost = " + srv.URL + "\ntoken = dapi-test-token\n"
	if err := os.WriteFile(cfgPath, []byte(cfgContent), 0o600); err != nil {
		t.Fatal(err)
	}
	store := settings.New(filepath.Join(dir, "settings.json"))
	pool := newClientPool(cfgPath, func() string { return "" })
	return &SecretService{pool: pool, store: store}, "test"
}

func TestSecretServiceCRUDRevealAndShare(t *testing.T) {
	var createdValue string
	var grantCalls []string

	mux := http.NewServeMux()
	mux.HandleFunc("/api/2.1/unity-catalog/secrets", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			if r.URL.Query().Get("catalog_name") != "main" || r.URL.Query().Get("schema_name") != "team" {
				http.Error(w, "missing filter", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"secrets": []map[string]any{
					{
						"catalog_name": "main",
						"schema_name":  "team",
						"name":         "openai_key",
						"full_name":    "main.team.openai_key",
						"comment":      "Shared LLM key",
						"owner":        "alice@corp.com",
					},
				},
			})
		case http.MethodPost:
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			createdValue, _ = body["value"].(string)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"catalog_name": body["catalog_name"],
				"schema_name":  body["schema_name"],
				"name":         body["name"],
				"full_name":    "main.team." + body["name"].(string),
				"comment":      body["comment"],
				"owner":        "alice@corp.com",
			})
		}
	})
	mux.HandleFunc("/api/2.1/unity-catalog/secrets/", func(w http.ResponseWriter, r *http.Request) {
		full := strings.TrimPrefix(r.URL.Path, "/api/2.1/unity-catalog/secrets/")
		switch r.Method {
		case http.MethodGet:
			resp := map[string]any{
				"catalog_name": "main",
				"schema_name":  "team",
				"name":         "openai_key",
				"full_name":    full,
				"owner":        "alice@corp.com",
			}
			if r.URL.Query().Get("include_value") == "true" {
				resp["effective_value"] = "sk-secret-123"
			}
			_ = json.NewEncoder(w).Encode(resp)
		case http.MethodPatch:
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"catalog_name": "main",
				"schema_name":  "team",
				"name":         "openai_key",
				"full_name":    full,
				"comment":      body["comment"],
			})
		case http.MethodDelete:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		}
	})
	mux.HandleFunc("/api/2.1/unity-catalog/permissions/", func(w http.ResponseWriter, r *http.Request) {
		rest := strings.TrimPrefix(r.URL.Path, "/api/2.1/unity-catalog/permissions/")
		if r.Method == http.MethodPatch {
			grantCalls = append(grantCalls, rest)
			// Simulate lacking permission on parent catalog while succeeding on secret & schema.
			if strings.HasPrefix(rest, "catalog/") {
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error_code":"PERMISSION_DENIED","message":"Not catalog owner"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"privilege_assignments": []map[string]any{
					{"principal": "data-eng", "privileges": []string{"READ_SECRET"}},
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"privilege_assignments": []map[string]any{
				{"principal": "data-eng", "privileges": []string{"READ_SECRET"}},
			},
		})
	})
	mux.HandleFunc("/api/2.1/unity-catalog/effective-permissions/", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"privilege_assignments": []map[string]any{
				{
					"principal": "data-eng",
					"privileges": []map[string]any{
						{"privilege": "READ_SECRET"},
						{"privilege": "MANAGE", "inherited_from_type": "SCHEMA", "inherited_from_name": "main.team"},
					},
				},
			},
		})
	})

	svc, prof := newMockSecretService(t, mux)

	// ListSecrets returns metadata without values.
	list, err := svc.ListSecrets(prof, "main", "team")
	if err != nil || len(list) != 1 || list[0].FullName != "main.team.openai_key" {
		t.Fatalf("ListSecrets: %+v %v", list, err)
	}

	// RevealSecret fetches effective_value when requested.
	val, err := svc.RevealSecret(prof, "main.team.openai_key")
	if err != nil || val != "sk-secret-123" {
		t.Fatalf("RevealSecret: %q %v", val, err)
	}

	// CreateSecret + immediate share with parent container warning handling.
	created, err := svc.CreateSecret(prof, CreateSecretInput{
		Catalog:          "main",
		Schema:           "team",
		Name:             "stripe_key",
		Value:            "rk_live_abc",
		Comment:          "Payments",
		SharePrincipal:   "data-eng",
		SharePrivileges:  []string{"READ_SECRET"},
		IncludeParentUse: true,
	})
	if err != nil {
		t.Fatalf("CreateSecret: %v", err)
	}
	if createdValue != "rk_live_abc" {
		t.Fatalf("expected secret value sent, got %q", createdValue)
	}
	if !created.ShareApplied || len(created.ShareWarnings) != 1 {
		t.Fatalf("expected share applied with 1 parent catalog warning, got %+v", created)
	}
	if len(grantCalls) != 3 {
		t.Fatalf("expected secret + catalog + schema grant attempts, got %v", grantCalls)
	}

	// Default location should now be remembered without storing any secret values.
	st, err := svc.State(prof)
	if err != nil || st.DefaultCatalog != "main" || st.DefaultSchema != "team" {
		t.Fatalf("State: %+v %v", st, err)
	}

	// Permissions include both direct and inherited grants.
	perms, err := svc.GetPermissions(prof, "secret", "main.team.openai_key")
	if err != nil || len(perms.Direct) != 1 || len(perms.Effective) != 2 {
		t.Fatalf("GetPermissions: %+v %v", perms, err)
	}

	// Update + Delete.
	upd, err := svc.UpdateSecret(prof, UpdateSecretInput{
		FullName:      "main.team.openai_key",
		UpdateComment: true,
		Comment:       "Rotated",
	})
	if err != nil || upd.Comment != "Rotated" {
		t.Fatalf("UpdateSecret: %+v %v", upd, err)
	}
	if err := svc.DeleteSecret(prof, "main.team.openai_key"); err != nil {
		t.Fatalf("DeleteSecret: %v", err)
	}
}

func TestCheckProjectSecretsStatuses(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/2.1/unity-catalog/secrets/", func(w http.ResponseWriter, r *http.Request) {
		full := strings.TrimPrefix(r.URL.Path, "/api/2.1/unity-catalog/secrets/")
		switch full {
		case "dev.app.ready_key":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"catalog_name": "dev", "schema_name": "app", "name": "ready_key", "full_name": full,
			})
		case "dev.app.denied_key":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error_code":"PERMISSION_DENIED","message":"denied"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error_code":"RESOURCE_DOES_NOT_EXIST","message":"not found"}`))
		}
	})

	svc, prof := newMockSecretService(t, mux)
	projDir := t.TempDir()
	_, err := svc.SaveProjectSecrets(projDir, []secrets.ManifestEntry{
		{EnvVar: "READY_KEY", Catalog: "${var.catalog}", Schema: "${var.schema}", Name: "ready_key", Required: true},
		{EnvVar: "DENIED_KEY", Catalog: "${var.catalog}", Schema: "${var.schema}", Name: "denied_key", Required: true},
		{EnvVar: "MISSING_KEY", Catalog: "${var.catalog}", Schema: "${var.schema}", Name: "missing_key"},
	}, map[string]string{"catalog": "dev", "schema": "app"})
	if err != nil {
		t.Fatal(err)
	}

	statuses, err := svc.CheckProjectSecrets(prof, projDir, map[string]string{"catalog": "dev", "schema": "app"})
	if err != nil || len(statuses) != 3 {
		t.Fatalf("CheckProjectSecrets: %+v %v", statuses, err)
	}
	got := map[string]string{}
	for _, st := range statuses {
		got[st.Entry.EnvVar] = st.Status
	}
	if got["READY_KEY"] != "ready" || got["DENIED_KEY"] != "denied" || got["MISSING_KEY"] != "missing" {
		t.Fatalf("unexpected statuses: %+v", got)
	}
}
