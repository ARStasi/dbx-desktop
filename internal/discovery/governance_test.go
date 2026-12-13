package discovery

import (
	"strings"
	"testing"
	"time"
)

func TestEvidenceQueriesAreScopedAndBound(t *testing.T) {
	now := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	q := EvidenceRequest{Identity: Identity{Profile: "A", WorkspaceID: "123", User: "me"}, Location: Location{Catalog: "main", Schema: "test", Table: "owner's data"}, Metastore: "meta", TableID: "abc", Kind: "lineage", From: "2026-11-01", Until: "2026-12-01", JobID: "99"}
	for _, kind := range []string{"lineage", "audit", "cost"} {
		q.Kind = kind
		stmt, params, err := EvidenceSQL(q, now)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(stmt, q.Location.Table) || !strings.Contains(stmt, "workspace_id = :workspace") || !strings.Contains(stmt, ":start") || !strings.Contains(stmt, ":end") || len(params) < 4 {
			t.Fatal(stmt, params)
		}
		switch kind {
		case "lineage":
			if !strings.Contains(stmt, "metastore_id = :metastore") || !strings.Contains(stmt, "LIMIT 21 OFFSET 0") {
				t.Fatal(stmt)
			}
		case "audit":
			if strings.Contains(stmt, "to_json") || strings.Contains(stmt, "SELECT *") {
				t.Fatal("raw audit payload")
			}
		case "cost":
			if !strings.Contains(stmt, "usage_metadata.job_id = :job") || !strings.Contains(stmt, "PARTITION BY record_id") {
				t.Fatal(stmt)
			}
		}
	}
	for _, mutate := range []func(*EvidenceRequest){
		func(q *EvidenceRequest) { q.Identity.WorkspaceID = "" },
		func(q *EvidenceRequest) { q.Metastore = "" },
		func(q *EvidenceRequest) { q.Kind = "other" },
		func(q *EvidenceRequest) { q.From = "2020-01-01" },
		func(q *EvidenceRequest) { q.Page = 10 },
		func(q *EvidenceRequest) { q.JobID = "1 or true" },
	} {
		test := q
		mutate(&test)
		if _, _, err := EvidenceSQL(test, now); err == nil {
			t.Fatal("invalid scope accepted", test)
		}
	}
}
