// Package access decides which app features a signed-in user can use, from
// facts gathered about their workspace: Unity Catalog, SQL warehouses they
// can see, and which system tables they can read.
//
// Features the user cannot use are hidden, not shown disabled. Each decision
// carries a reason so the app can explain what is missing and why.
package access

import (
	"errors"
	"strings"

	"github.com/databricks/databricks-sdk-go/apierr"
)

// Level is how sure the app is that the user can read something.
type Level string

const (
	// Yes means the metadata check passed: the user can query it.
	Yes Level = "yes"
	// No means the check failed with a definite answer, such as missing
	// permission or a system schema that is not enabled.
	No Level = "no"
	// Unknown means the check itself failed, for example a timeout. Features
	// stay visible, and a query that fails for lack of access hides them.
	Unknown Level = "unknown"
)

// System tables the app knows how to use.
const (
	BillingUsage   = "system.billing.usage"
	ListPrices     = "system.billing.list_prices"
	QueryHistory   = "system.query.history"
	JobRunTimeline = "system.lakeflow.job_run_timeline"
	Jobs           = "system.lakeflow.jobs"
	Audit          = "system.access.audit"
)

// SystemTables is every system table checked, in display order.
var SystemTables = []string{BillingUsage, ListPrices, QueryHistory, JobRunTimeline, Jobs, Audit}

// Table is the result of checking one table.
type Table struct {
	Name   string `json:"name"`
	Access Level  `json:"access"`
	Reason string `json:"reason"`
}

// Feature IDs. Insights sections are prefixed with "insights.".
const (
	FeatureSQL             = "sql"
	FeatureVolumes         = "volumes"
	FeatureSecrets         = "secrets"
	FeatureInsights        = "insights"
	FeatureInsightsCost    = "insights.cost"
	FeatureInsightsQueries = "insights.queries"
	FeatureInsightsJobs    = "insights.jobs"
	FeatureInsightsAudit   = "insights.audit"
)

// Feature says whether the user can use one part of the app.
type Feature struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Available bool   `json:"available"`
	// Reason explains what is missing when Available is false, or a
	// limitation when it is true (for example costs shown in DBUs only).
	Reason string `json:"reason"`
}

// Facts is what was learned about a workspace and user.
type Facts struct {
	// UnityCatalog is Yes when a metastore is assigned to the workspace.
	UnityCatalog       Level
	UnityCatalogReason string
	// Warehouses is how many SQL warehouses the user can see. It is -1 when
	// the list could not be fetched.
	Warehouses int
	Tables     map[string]Table
}

func (f Facts) table(name string) Table {
	if t, ok := f.Tables[name]; ok {
		return t
	}
	return Table{Name: name, Access: Unknown, Reason: "Not checked."}
}

// usable reports whether a feature that needs this table should be shown.
func (f Facts) usable(name string) bool { return f.table(name).Access != No }

// Evaluate turns facts into feature decisions, in display order.
func Evaluate(f Facts) []Feature {
	var out []Feature

	sql := Feature{ID: FeatureSQL, Label: "SQL scratchpad", Available: f.Warehouses != 0}
	if f.Warehouses == 0 {
		sql.Reason = "You cannot see any SQL warehouses in this workspace. Ask an admin for CAN USE on a warehouse."
	}
	out = append(out, sql)

	vol := Feature{ID: FeatureVolumes, Label: "Volumes", Available: f.UnityCatalog != No}
	if f.UnityCatalog == No {
		vol.Reason = f.UnityCatalogReason
		if vol.Reason == "" {
			vol.Reason = "This workspace has no Unity Catalog metastore."
		}
	}
	out = append(out, vol)
	out = append(out, Feature{ID: "data", Label: "Data Explorer", Available: vol.Available, Reason: vol.Reason},
		Feature{ID: "jobs", Label: "Jobs & Pipelines", Available: true, Reason: "Run, log and recovery permissions are checked separately by Databricks."})

	sec := Feature{ID: FeatureSecrets, Label: "Secrets", Available: f.UnityCatalog != No}
	if f.UnityCatalog == No {
		sec.Reason = f.UnityCatalogReason
		if sec.Reason == "" {
			sec.Reason = "Unity Catalog secrets need a Unity Catalog metastore."
		}
	}
	out = append(out, sec)

	// Every Insights section runs SQL on a warehouse against system tables.
	needs := func(id, label string, tables ...string) Feature {
		ft := Feature{ID: id, Label: label, Available: true}
		if f.Warehouses == 0 {
			ft.Available = false
			ft.Reason = "Needs a SQL warehouse you can use."
			return ft
		}
		var missing []string
		for _, t := range tables {
			if !f.usable(t) {
				missing = append(missing, t)
			}
		}
		if len(missing) > 0 {
			ft.Available = false
			ft.Reason = "Needs SELECT on " + strings.Join(missing, ", ") + "."
		}
		return ft
	}

	cost := needs(FeatureInsightsCost, "Cost", BillingUsage)
	if cost.Available && !f.usable(ListPrices) {
		cost.Reason = "Shown in DBUs only. Dollar estimates need SELECT on " + ListPrices + "."
	}
	queries := needs(FeatureInsightsQueries, "Query performance", QueryHistory)
	jobs := needs(FeatureInsightsJobs, "Job reliability", JobRunTimeline)
	if jobs.Available && !f.usable(Jobs) {
		jobs.Reason = "Jobs are shown by ID. Names need SELECT on " + Jobs + "."
	}
	audit := needs(FeatureInsightsAudit, "Audit", Audit)

	sections := []Feature{cost, queries, jobs, audit}
	insights := Feature{ID: FeatureInsights, Label: "Insights"}
	for _, s := range sections {
		if s.Available {
			insights.Available = true
		}
	}
	if !insights.Available {
		insights.Reason = "Insights are built on Unity Catalog system tables, and you cannot read any of the ones it uses."
		if f.Warehouses == 0 {
			insights.Reason = "Insights need a SQL warehouse you can use."
		}
	}
	out = append(out, insights)
	return append(out, sections...)
}

// ClassifyProbe interprets the result of fetching a table's metadata.
func ClassifyProbe(name string, browseOnly bool, err error) Table {
	t := Table{Name: name}
	switch {
	case err == nil && browseOnly:
		t.Access, t.Reason = No, "You can see this table but not query it (BROWSE only)."
	case err == nil:
		t.Access = Yes
	case errors.Is(err, apierr.ErrPermissionDenied):
		t.Access, t.Reason = No, "You do not have SELECT on this table."
	case errors.Is(err, apierr.ErrNotFound):
		t.Access, t.Reason = No, "Not available: the system schema may not be enabled, or you lack USE SCHEMA."
	default:
		t.Access, t.Reason = Unknown, "Could not check: "+firstLine(err.Error())
	}
	return t
}

// IsPermissionError reports whether a failed statement's message means the
// user lacks access, as opposed to a syntax or warehouse problem.
func IsPermissionError(msg string) bool {
	m := strings.ToUpper(msg)
	for _, s := range []string{"PERMISSION_DENIED", "INSUFFICIENT_PERMISSIONS", "INSUFFICIENT_PRIVILEGES", "DOES NOT HAVE SELECT", "DOES NOT HAVE USE"} {
		if strings.Contains(m, s) {
			return true
		}
	}
	return false
}

// TablesIn returns the known system tables a statement mentions.
func TablesIn(statement string) []string {
	lower := strings.ToLower(statement)
	var out []string
	for _, t := range SystemTables {
		if strings.Contains(lower, t) {
			out = append(out, t)
		}
	}
	return out
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if len(s) > 200 {
		s = s[:200] + "…"
	}
	return s
}
