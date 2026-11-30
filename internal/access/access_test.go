package access

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/databricks/databricks-sdk-go/apierr"
)

func allTables(level Level) map[string]Table {
	m := map[string]Table{}
	for _, t := range SystemTables {
		m[t] = Table{Name: t, Access: level}
	}
	return m
}

func byID(fs []Feature) map[string]Feature {
	m := map[string]Feature{}
	for _, f := range fs {
		m[f.ID] = f
	}
	return m
}

func TestEvaluateFullAccess(t *testing.T) {
	got := byID(Evaluate(Facts{UnityCatalog: Yes, Warehouses: 2, Tables: allTables(Yes)}))
	for _, id := range []string{FeatureSQL, FeatureVolumes, FeatureInsights, FeatureInsightsCost, FeatureInsightsQueries, FeatureInsightsJobs, FeatureInsightsAudit} {
		if !got[id].Available {
			t.Errorf("%s: want available, got %+v", id, got[id])
		}
		if got[id].Reason != "" {
			t.Errorf("%s: want no limitation, got %q", id, got[id].Reason)
		}
	}
}

func TestEvaluateNoSystemTables(t *testing.T) {
	got := byID(Evaluate(Facts{UnityCatalog: Yes, Warehouses: 1, Tables: allTables(No)}))
	if !got[FeatureSQL].Available || !got[FeatureVolumes].Available {
		t.Fatal("core features should stay available")
	}
	if got[FeatureInsights].Available {
		t.Fatal("insights should be hidden without system tables")
	}
	if !strings.Contains(got[FeatureInsightsCost].Reason, BillingUsage) {
		t.Errorf("cost reason should name the table: %q", got[FeatureInsightsCost].Reason)
	}
}

func TestEvaluatePartial(t *testing.T) {
	tables := allTables(No)
	tables[BillingUsage] = Table{Name: BillingUsage, Access: Yes}
	tables[JobRunTimeline] = Table{Name: JobRunTimeline, Access: Unknown}
	got := byID(Evaluate(Facts{UnityCatalog: Yes, Warehouses: 1, Tables: tables}))
	if !got[FeatureInsights].Available || !got[FeatureInsightsCost].Available {
		t.Fatal("cost should be available")
	}
	if !strings.Contains(got[FeatureInsightsCost].Reason, "DBUs only") {
		t.Errorf("cost should note missing prices: %q", got[FeatureInsightsCost].Reason)
	}
	if !got[FeatureInsightsJobs].Available {
		t.Error("unknown access should keep a feature visible")
	}
	if got[FeatureInsightsQueries].Available || got[FeatureInsightsAudit].Available {
		t.Error("denied sections should be hidden")
	}
}

func TestEvaluateNoWarehouses(t *testing.T) {
	got := byID(Evaluate(Facts{UnityCatalog: No, UnityCatalogReason: "no metastore", Warehouses: 0, Tables: allTables(Yes)}))
	if got[FeatureSQL].Available || got[FeatureInsights].Available || got[FeatureVolumes].Available {
		t.Fatalf("want sql, insights and volumes hidden: %+v", got)
	}
	if got[FeatureVolumes].Reason != "no metastore" {
		t.Errorf("volumes reason: %q", got[FeatureVolumes].Reason)
	}
}

func TestEvaluateWarehouseListFailed(t *testing.T) {
	got := byID(Evaluate(Facts{UnityCatalog: Unknown, Warehouses: -1, Tables: allTables(Unknown)}))
	if !got[FeatureSQL].Available || !got[FeatureInsights].Available || !got[FeatureVolumes].Available {
		t.Fatal("failed checks should not hide features")
	}
}

func TestClassifyProbe(t *testing.T) {
	cases := []struct {
		browse bool
		err    error
		want   Level
	}{
		{false, nil, Yes},
		{true, nil, No},
		{false, fmt.Errorf("get: %w", apierr.ErrPermissionDenied), No},
		{false, fmt.Errorf("get: %w", apierr.ErrResourceDoesNotExist), No},
		{false, errors.New("context deadline exceeded"), Unknown},
	}
	for i, c := range cases {
		if got := ClassifyProbe(BillingUsage, c.browse, c.err); got.Access != c.want {
			t.Errorf("case %d: got %s, want %s", i, got.Access, c.want)
		}
	}
}

func TestIsPermissionError(t *testing.T) {
	if !IsPermissionError("[INSUFFICIENT_PERMISSIONS] Insufficient privileges: User does not have SELECT on Table 'system.billing.usage'.") {
		t.Error("should detect insufficient permissions")
	}
	if IsPermissionError("[PARSE_SYNTAX_ERROR] Syntax error at or near 'FORM'") {
		t.Error("syntax error is not a permission error")
	}
}

func TestTablesIn(t *testing.T) {
	got := TablesIn("SELECT * FROM System.Billing.Usage u JOIN system.billing.list_prices p")
	if len(got) != 2 || got[0] != BillingUsage || got[1] != ListPrices {
		t.Errorf("got %v", got)
	}
}
