// Package insights builds the SQL behind the Insights view: cost, query
// performance, job reliability and audit reports over Unity Catalog system
// tables. The statements are plain SQL so the user can open any of them in
// the SQL scratchpad, change it and keep it.
package insights

import (
	"fmt"
	"strconv"
	"strings"
)

// Params narrows a report.
type Params struct {
	// Days is how far back to look, 1 to 365.
	Days int `json:"days"`
	// WorkspaceID limits the report to one workspace. Empty means every
	// workspace whose data the user can read.
	WorkspaceID string `json:"workspaceId"`
	// Mine limits the report to the user's own usage, queries or jobs.
	Mine bool `json:"mine"`

	// Prices adds list-price cost estimates from system.billing.list_prices.
	Prices bool `json:"-"`
	// JobNames joins system.lakeflow.jobs for job names and owners.
	JobNames bool `json:"-"`
}

// Report IDs.
const (
	CostDaily       = "cost.daily"
	CostTop         = "cost.top"
	QueriesSummary  = "queries.summary"
	QueriesSlowest  = "queries.slowest"
	QueriesFailed   = "queries.failed"
	JobsReliability = "jobs.reliability"
	AuditChanges    = "audit.permissions"
	AuditDenied     = "audit.denied"
)

// IDs lists every report.
var IDs = []string{CostDaily, CostTop, QueriesSummary, QueriesSlowest, QueriesFailed, JobsReliability, AuditChanges, AuditDenied}

// Build returns the statement for a report.
func Build(id string, p Params) (string, error) {
	if p.Days < 1 {
		p.Days = 30
	}
	if p.Days > 365 {
		p.Days = 365
	}
	if p.WorkspaceID != "" {
		if _, err := strconv.ParseUint(p.WorkspaceID, 10, 64); err != nil {
			return "", fmt.Errorf("invalid workspace ID %q", p.WorkspaceID)
		}
	}
	switch id {
	case CostDaily:
		return costDaily(p), nil
	case CostTop:
		return costTop(p), nil
	case QueriesSummary:
		return queriesSummary(p), nil
	case QueriesSlowest:
		return queriesSlowest(p), nil
	case QueriesFailed:
		return queriesFailed(p), nil
	case JobsReliability:
		return jobsReliability(p), nil
	case AuditChanges:
		return auditChanges(p), nil
	case AuditDenied:
		return auditDenied(p), nil
	}
	return "", fmt.Errorf("unknown report %q", id)
}

// where joins the non-empty conditions into a WHERE clause.
func where(conds ...string) string {
	var keep []string
	for _, c := range conds {
		if c != "" {
			keep = append(keep, c)
		}
	}
	return "WHERE " + strings.Join(keep, "\n  AND ")
}

func wsFilter(col string, p Params) string {
	if p.WorkspaceID == "" {
		return ""
	}
	return fmt.Sprintf("%s = '%s'", col, p.WorkspaceID)
}

func when(ok bool, s string) string {
	if ok {
		return s
	}
	return ""
}

func header(title string, p Params) string {
	scope := "all workspaces you can read"
	if p.WorkspaceID != "" {
		scope = "workspace " + p.WorkspaceID
	}
	if p.Mine {
		scope += ", your own activity"
	}
	return fmt.Sprintf("-- %s: last %d days, %s\n", title, p.Days, scope)
}

// pricesCTE picks the list price in effect when each usage record ended.
const pricesCTE = `WITH prices AS (
  SELECT sku_name, cloud, usage_unit, price_start_time, price_end_time,
         pricing.default AS unit_price
  FROM system.billing.list_prices
  WHERE currency_code = 'USD'
)
`

const pricesJoin = `LEFT JOIN prices p
  ON u.sku_name = p.sku_name AND u.cloud = p.cloud AND u.usage_unit = p.usage_unit
  AND u.usage_end_time >= p.price_start_time
  AND (p.price_end_time IS NULL OR u.usage_end_time < p.price_end_time)
`

func costDaily(p Params) string {
	var b strings.Builder
	b.WriteString(header("Daily usage by product", p))
	if p.Prices {
		b.WriteString(pricesCTE)
	}
	b.WriteString("SELECT\n  u.usage_date,\n  u.billing_origin_product AS product,\n")
	b.WriteString("  ROUND(SUM(CASE WHEN u.usage_unit = 'DBU' THEN u.usage_quantity END), 2) AS dbus")
	if p.Prices {
		b.WriteString(",\n  ROUND(SUM(u.usage_quantity * p.unit_price), 2) AS list_cost_usd")
	}
	b.WriteString("\nFROM system.billing.usage u\n")
	if p.Prices {
		b.WriteString(pricesJoin)
	}
	b.WriteString(where(
		fmt.Sprintf("u.usage_date >= date_sub(current_date(), %d)", p.Days),
		wsFilter("u.workspace_id", p),
		when(p.Mine, "u.identity_metadata.run_as = current_user()"),
	))
	b.WriteString("\nGROUP BY ALL\nORDER BY u.usage_date, product")
	return b.String()
}

func costTop(p Params) string {
	var b strings.Builder
	b.WriteString(header("Top resources by usage", p))
	if p.Prices {
		b.WriteString(pricesCTE)
	}
	b.WriteString(`SELECT
  CASE
    WHEN u.usage_metadata.job_id IS NOT NULL THEN 'Job'
    WHEN u.usage_metadata.dlt_pipeline_id IS NOT NULL THEN 'Pipeline'
    WHEN u.usage_metadata.warehouse_id IS NOT NULL THEN 'SQL warehouse'
    WHEN u.usage_metadata.endpoint_name IS NOT NULL THEN 'Serving endpoint'
    WHEN u.usage_metadata.app_id IS NOT NULL THEN 'App'
    WHEN u.usage_metadata.notebook_id IS NOT NULL THEN 'Notebook'
    WHEN u.usage_metadata.cluster_id IS NOT NULL THEN 'Cluster'
    ELSE u.billing_origin_product
  END AS kind,
  COALESCE(u.usage_metadata.job_id, u.usage_metadata.dlt_pipeline_id, u.usage_metadata.warehouse_id,
           u.usage_metadata.endpoint_name, u.usage_metadata.app_id, u.usage_metadata.notebook_id,
           u.usage_metadata.cluster_id, u.sku_name) AS resource_id,
  MAX(COALESCE(u.usage_metadata.job_name, u.usage_metadata.app_name, u.usage_metadata.notebook_path,
               u.usage_metadata.endpoint_name)) AS name,
  u.workspace_id,
  ROUND(SUM(CASE WHEN u.usage_unit = 'DBU' THEN u.usage_quantity END), 2) AS dbus`)
	if p.Prices {
		b.WriteString(",\n  ROUND(SUM(u.usage_quantity * p.unit_price), 2) AS list_cost_usd")
	}
	b.WriteString("\nFROM system.billing.usage u\n")
	if p.Prices {
		b.WriteString(pricesJoin)
	}
	b.WriteString(where(
		fmt.Sprintf("u.usage_date >= date_sub(current_date(), %d)", p.Days),
		wsFilter("u.workspace_id", p),
		when(p.Mine, "u.identity_metadata.run_as = current_user()"),
	))
	b.WriteString("\nGROUP BY kind, resource_id, u.workspace_id\n")
	if p.Prices {
		b.WriteString("ORDER BY list_cost_usd DESC NULLS LAST, dbus DESC NULLS LAST\n")
	} else {
		b.WriteString("ORDER BY dbus DESC NULLS LAST\n")
	}
	b.WriteString("LIMIT 25")
	return b.String()
}

func queryFilters(p Params, extra ...string) string {
	conds := append([]string{
		fmt.Sprintf("start_time >= current_timestamp() - INTERVAL %d DAYS", p.Days),
		wsFilter("workspace_id", p),
		when(p.Mine, "executed_by = current_user()"),
	}, extra...)
	return where(conds...)
}

func queriesSummary(p Params) string {
	return header("Query summary", p) + `SELECT
  COUNT(*) AS statements,
  COUNT_IF(execution_status = 'FAILED') AS failed,
  COUNT(DISTINCT executed_by) AS users,
  ROUND(PERCENTILE(total_duration_ms, 0.5) / 1000, 2) AS p50_seconds,
  ROUND(PERCENTILE(total_duration_ms, 0.95) / 1000, 2) AS p95_seconds,
  ROUND(SUM(read_bytes) / POWER(1024, 3), 2) AS read_gib
FROM system.query.history
` + queryFilters(p)
}

func queriesSlowest(p Params) string {
	return header("Slowest statements", p) + `SELECT
  start_time,
  executed_by,
  execution_status AS status,
  compute.warehouse_id AS warehouse_id,
  ROUND(total_duration_ms / 1000, 1) AS duration_s,
  ROUND((COALESCE(waiting_for_compute_duration_ms, 0) + COALESCE(waiting_at_capacity_duration_ms, 0)) / 1000, 1) AS queued_s,
  read_bytes,
  produced_rows,
  statement_id,
  statement_text
FROM system.query.history
` + queryFilters(p, "execution_status IN ('FINISHED', 'FAILED')") + `
ORDER BY total_duration_ms DESC
LIMIT 50`
}

func queriesFailed(p Params) string {
	return header("Failed statements", p) + `SELECT
  start_time,
  executed_by,
  compute.warehouse_id AS warehouse_id,
  error_message,
  statement_id,
  statement_text
FROM system.query.history
` + queryFilters(p, "execution_status = 'FAILED'") + `
ORDER BY start_time DESC
LIMIT 100`
}

func jobsReliability(p Params) string {
	var b strings.Builder
	b.WriteString(header("Job reliability", p))
	b.WriteString(`WITH runs AS (
  -- Runs longer than an hour span several rows; the last row holds the result.
  SELECT workspace_id, job_id, run_id,
         MIN(period_start_time) AS start_time,
         MAX(period_end_time) AS end_time,
         MAX_BY(result_state, period_end_time) AS result_state,
         MAX_BY(termination_code, period_end_time) AS termination_code
  FROM system.lakeflow.job_run_timeline
  `)
	b.WriteString(where(
		fmt.Sprintf("period_start_time >= current_timestamp() - INTERVAL %d DAYS", p.Days),
		wsFilter("workspace_id", p),
	))
	b.WriteString("\n  GROUP BY ALL\n)")
	if p.JobNames {
		b.WriteString(`,
names AS (
  SELECT workspace_id, job_id,
         MAX_BY(name, change_time) AS name,
         MAX_BY(run_as_user_name, change_time) AS run_as,
         MAX_BY(creator_user_name, change_time) AS creator
  FROM system.lakeflow.jobs
  GROUP BY ALL
)`)
	}
	b.WriteString("\nSELECT\n  r.job_id,\n")
	if p.JobNames {
		b.WriteString("  n.name,\n  n.run_as,\n")
	}
	b.WriteString(`  r.workspace_id,
  COUNT(*) AS runs,
  COUNT_IF(r.result_state IN ('FAILED', 'ERROR', 'TIMED_OUT')) AS failures,
  ROUND(100 * COUNT_IF(r.result_state IN ('FAILED', 'ERROR', 'TIMED_OUT'))
        / NULLIF(COUNT_IF(r.result_state IS NOT NULL), 0), 1) AS failure_pct,
  ROUND(AVG(timestampdiff(SECOND, r.start_time, r.end_time)) / 60, 1) AS avg_minutes,
  ROUND(MAX(timestampdiff(SECOND, r.start_time, r.end_time)) / 60, 1) AS max_minutes,
  MAX(r.end_time) AS last_run,
  MAX_BY(r.termination_code, r.end_time) FILTER (WHERE r.result_state IN ('FAILED', 'ERROR', 'TIMED_OUT')) AS last_failure_code
FROM runs r
`)
	if p.JobNames {
		b.WriteString("LEFT JOIN names n ON r.workspace_id = n.workspace_id AND r.job_id = n.job_id\n")
		if p.Mine {
			b.WriteString("WHERE n.run_as = current_user() OR n.creator = current_user()\n")
		}
	}
	b.WriteString("GROUP BY ALL\nORDER BY failures DESC, runs DESC\nLIMIT 100")
	return b.String()
}

func auditFilters(p Params, extra ...string) string {
	conds := append([]string{
		fmt.Sprintf("event_date >= date_sub(current_date(), %d)", p.Days),
		wsFilter("workspace_id", p),
		when(p.Mine, "user_identity.email = current_user()"),
	}, extra...)
	return where(conds...)
}

const auditTarget = `COALESCE(request_params['full_name_arg'], request_params['securable_full_name'],
           request_params['name'], request_params['object_id'], request_params['resourceId'],
           request_params['path']) AS target`

func auditChanges(p Params) string {
	return header("Permission and access changes", p) + `SELECT
  event_time,
  user_identity.email AS actor,
  service_name,
  action_name,
  ` + auditTarget + `,
  response.status_code AS status,
  to_json(request_params) AS details
FROM system.access.audit
` + auditFilters(p, `(
    action_name ILIKE '%permission%' OR action_name ILIKE '%acl%'
    OR action_name ILIKE '%grant%' OR action_name ILIKE '%revoke%'
    OR action_name IN ('addPrincipalToGroup', 'removePrincipalFromGroup', 'createGroup', 'deleteGroup')
  )
  -- Reads and snapshots mention permissions but change nothing.
  AND NOT (action_name ILIKE 'get%' OR action_name ILIKE 'list%' OR action_name ILIKE '%snapshot%')`) + `
ORDER BY event_time DESC
LIMIT 200`
}

func auditDenied(p Params) string {
	return header("Denied requests", p) + `SELECT
  user_identity.email AS actor,
  service_name,
  action_name,
  ` + auditTarget + `,
  COUNT(*) AS attempts,
  MAX(event_time) AS last_attempt,
  MAX(response.error_message) AS error_message
FROM system.access.audit
` + auditFilters(p, "response.status_code IN (401, 403)") + `
GROUP BY ALL
ORDER BY attempts DESC
LIMIT 100`
}
