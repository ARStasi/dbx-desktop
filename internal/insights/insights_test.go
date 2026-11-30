package insights

import (
	"strings"
	"testing"
)

func TestBuildAll(t *testing.T) {
	for _, id := range IDs {
		for _, p := range []Params{{}, {Days: 7, WorkspaceID: "123", Mine: true, Prices: true, JobNames: true}} {
			q, err := Build(id, p)
			if err != nil {
				t.Fatalf("%s: %v", id, err)
			}
			if !strings.Contains(q, "system.") {
				t.Errorf("%s: no system table in %q", id, q)
			}
		}
	}
}

func TestBuildFilters(t *testing.T) {
	q, _ := Build(CostDaily, Params{Days: 14, WorkspaceID: "42", Mine: true})
	for _, want := range []string{"date_sub(current_date(), 14)", "u.workspace_id = '42'", "run_as = current_user()"} {
		if !strings.Contains(q, want) {
			t.Errorf("missing %q in:\n%s", want, q)
		}
	}
	if strings.Contains(q, "list_prices") {
		t.Error("prices must not be joined unless allowed")
	}
	q, _ = Build(CostDaily, Params{Prices: true})
	if !strings.Contains(q, "list_prices") || strings.Contains(q, "workspace_id =") {
		t.Errorf("want prices and no workspace filter:\n%s", q)
	}
}

func TestBuildClampsAndValidates(t *testing.T) {
	q, _ := Build(QueriesSummary, Params{Days: 9999})
	if !strings.Contains(q, "INTERVAL 365 DAYS") {
		t.Errorf("days should clamp to 365:\n%s", q)
	}
	if _, err := Build(QueriesSummary, Params{WorkspaceID: "1' OR '1'='1"}); err == nil {
		t.Error("non-numeric workspace ID must be rejected")
	}
	if _, err := Build("nope", Params{}); err == nil {
		t.Error("unknown report must fail")
	}
}

func TestJobNamesOptional(t *testing.T) {
	q, _ := Build(JobsReliability, Params{Mine: true})
	if strings.Contains(q, "system.lakeflow.jobs\n") || strings.Contains(q, "n.name") {
		t.Errorf("jobs table must not be used without access:\n%s", q)
	}
	q, _ = Build(JobsReliability, Params{JobNames: true})
	if !strings.Contains(q, "n.name") {
		t.Error("want job names")
	}
}
