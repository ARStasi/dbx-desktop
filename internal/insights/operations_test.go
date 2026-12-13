package insights

import (
	"strings"
	"testing"
	"time"
)

func TestOperationsSQL(t *testing.T) {
	today := time.Date(2026, 12, 12, 19, 0, 0, 0, time.UTC)
	s := OperationsScope{IDs: []string{"11", "11", "22"}, From: "2026-12-05", Until: "2026-12-12"}
	for _, test := range []struct{ metric, unique, aggregation string }{
		{"usage", "workspace_id, record_id", "sum(usage_quantity)"},
		{"jobs", "workspace_id, job_id, run_id", "result_state IS NOT NULL"},
		{"queries", "workspace_id, statement_id", "percentile(total_duration_ms, 0.95)"},
	} {
		q, err := OperationsSQL(test.metric, s, today)
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"workspace_id IN ('11', '22')", "GROUPING SETS ((workspace_id), ())", test.unique, test.aggregation} {
			if !strings.Contains(q, want) {
				t.Errorf("%s missing %s", test.metric, want)
			}
		}
		if strings.Contains(q, "LIMIT") {
			t.Fatal("totals cannot be computed from top lists")
		}
	}
	for _, metric := range []string{"cost.daily", "jobs.failures", "queries.summary", "audit.denied"} {
		if _, err := OperationsSQL(metric, s, today); err == nil {
			t.Error("multi-workspace detail allowed")
		}
		one := s
		one.IDs = []string{"11"}
		q, err := OperationsSQL(metric, one, today)
		if err != nil || !strings.Contains(q, "workspace_id IN ('11')") {
			t.Errorf("%s: %s %v", metric, q, err)
		}
	}
	for _, bad := range [][]string{nil, {""}, {"01"}, {"-1"}, {"0"}, {"1' OR TRUE --"}, {"9999999999999999999999"}, make([]string, 101)} {
		s.IDs = bad
		if _, err := OperationsSQL("jobs", s, today); err == nil {
			t.Errorf("allowed %v", bad)
		}
	}
	s.IDs = []string{"11"}
	for _, until := range []string{"2026-12-05", "2026-12-13", "' OR TRUE --"} {
		s.Until = until
		if _, err := OperationsSQL("usage", s, today); err == nil {
			t.Errorf("allowed end %q", until)
		}
	}
}

func TestOperationsTrends(t *testing.T) {
	today := time.Date(2026, 12, 12, 19, 0, 0, 0, time.UTC)
	s := OperationsScope{IDs: []string{"11"}, From: "2026-11-01", Until: "2026-12-12", Tag: "team"}
	for metric, want := range map[string]string{"budget.utilization": "system.compute.node_timeline", "budget.usd": "p.price_end_time", "budget.dbu": "custom_tags['team']", "trend.tasks": "job_run_id", "trend.jobs": "count(result_state) OVER", "trend.queries": "sha2("} {
		q, err := OperationsSQL(metric, s, today)
		if err != nil || !strings.Contains(q, want) || !strings.Contains(q, "workspace_id IN ('11')") {
			t.Errorf("%s: %s %v", metric, q, err)
		}
		if metric == "trend.jobs" || metric == "trend.tasks" {
			for _, field := range []string{"src.run_id AS attempt_id", "AS compute_hash", "AS setup", "AS execution"} {
				if !strings.Contains(q, field) {
					t.Errorf("%s missing %s", metric, field)
				}
			}
		}
		if metric == "budget.utilization" && (strings.Count(q, "workspace_id IN ('11')") != 2 || !strings.Contains(q, "HAVING count(*) >= 60")) {
			t.Error("missing scope or sample guard")
		}
		if metric == "budget.dbu" && strings.Contains(q, "prices") {
			t.Error("DBU requires no price permission")
		}
	}
	s.Tag = "team'] OR 1=1 --"
	if _, err := OperationsSQL("budget.dbu", s, today); err == nil {
		t.Fatal("unsafe tag key")
	}
}
