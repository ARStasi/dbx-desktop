package insights

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// OperationsScope is an explicit list in one reporting workspace. The exclusive
// UTC end date keeps different warehouses and local time zones in agreement.
type OperationsScope struct {
	IDs   []string `json:"ids"`
	From  string   `json:"from"`
	Until string   `json:"until"`
	Tag   string   `json:"tag,omitempty"`
}

func (s OperationsScope) validate(now time.Time) (ids string, from, until time.Time, err error) {
	from, e1 := time.Parse(time.DateOnly, s.From)
	until, e2 := time.Parse(time.DateOnly, s.Until)
	if e1 != nil || e2 != nil || !from.Before(until) || until.After(now.UTC().Truncate(24*time.Hour)) || until.Sub(from) > 90*24*time.Hour {
		return "", from, until, errors.New("choose 1 to 90 complete UTC days")
	}
	if len(s.IDs) == 0 || len(s.IDs) > 100 {
		return "", from, until, errors.New("choose 1 to 100 workspace IDs")
	}
	seen := map[string]bool{}
	var values []string
	for _, id := range s.IDs {
		n, e := strconv.ParseUint(id, 10, 63)
		if e != nil || n == 0 || strconv.FormatUint(n, 10) != id {
			return "", from, until, errors.New("invalid workspace ID")
		}
		if !seen[id] {
			seen[id] = true
			values = append(values, "'"+id+"'")
		}
	}
	return strings.Join(values, ", "), from, until, nil
}

// OperationsSQL deliberately has no implicit all-readable scope. Each
// independent source returns its own total from the selected observations.
func OperationsSQL(metric string, scope OperationsScope, now time.Time) (string, error) {
	ids, from, until, err := scope.validate(now)
	if err != nil {
		return "", err
	}
	base := "workspace_id IN (" + ids + ")"
	dates := fmt.Sprintf("usage_date >= DATE '%s' AND usage_date < DATE '%s'", scope.From, scope.Until)
	window := func(field string) string {
		return fmt.Sprintf("%s >= timestamp_millis(%d) AND %s < timestamp_millis(%d)", field, from.UnixMilli(), field, until.UnixMilli())
	}

	const billing = `WITH facts AS (
  SELECT workspace_id, record_id, usage_quantity, usage_end_time, usage_date,
         billing_origin_product AS product
  FROM system.billing.usage
  WHERE %s AND %s AND usage_unit = 'DBU'
  QUALIFY row_number() OVER (PARTITION BY workspace_id, record_id ORDER BY ingestion_date DESC) = 1
)
`
	const jobs = `WITH completed AS (
  SELECT workspace_id, job_id, run_id, result_state, period_end_time,
         result_state IN ('FAILED','ERROR','TIMED_OUT') AS failed
  FROM system.lakeflow.job_run_timeline
  WHERE %s AND %s AND result_state IS NOT NULL
  QUALIFY row_number() OVER (PARTITION BY workspace_id, job_id, run_id ORDER BY period_end_time DESC) = 1
)
`
	const queries = `WITH statements AS (
  SELECT workspace_id, statement_id, execution_status, total_duration_ms, end_time,
         compute.warehouse_id AS warehouse_id
  FROM system.query.history
  WHERE %s AND %s AND execution_status IN ('FINISHED','FAILED','CANCELED')
  QUALIFY row_number() OVER (PARTITION BY workspace_id, statement_id ORDER BY end_time DESC) = 1
)
`
	const group = "\nGROUP BY GROUPING SETS ((workspace_id), ()) HAVING count(*) > 0"
	const queryMetrics = `count_if(execution_status = 'FAILED') AS failed, count(*) AS total,
       percentile(total_duration_ms, 0.95) AS p95, unix_millis(max(end_time)) AS latest`
	switch metric {
	case "budget.utilization":
		return utilizationSQL(base, window("start_time")), nil
	case "budget.dbu", "budget.usd":
		return budgetSQL(metric == "budget.usd", scope, base, dates)
	case "trend.jobs", "trend.tasks":
		return attemptsSQL(metric == "trend.tasks", base, window("period_end_time")), nil
	case "trend.queries":
		return queryTrendsSQL(base, window("end_time")), nil
	case "usage":
		return fmt.Sprintf(billing, base, dates) + `SELECT workspace_id, sum(usage_quantity) AS dbus,
       unix_millis(max(usage_end_time)) AS latest FROM facts` + group, nil
	case "jobs":
		return fmt.Sprintf(jobs, base, window("period_end_time")) + `SELECT workspace_id, count_if(failed) AS failed, count(*) AS total,
       max_by(job_id, struct(period_end_time, run_id)) FILTER (WHERE failed) AS job_id,
       max_by(run_id, struct(period_end_time, run_id)) FILTER (WHERE failed) AS run_id,
       unix_millis(max(period_end_time)) AS latest FROM completed` + group, nil
	case "queries":
		return fmt.Sprintf(queries, base, window("end_time")) + "SELECT workspace_id, " + queryMetrics + " FROM statements" + group, nil
	}

	if len(scope.IDs) != 1 {
		return "", errors.New("select one workspace for evidence")
	}
	switch metric {
	case "cost.daily":
		return fmt.Sprintf(billing, base, dates) + `SELECT usage_date, product, sum(usage_quantity) AS dbus
FROM facts GROUP BY usage_date, product ORDER BY usage_date DESC, dbus DESC`, nil
	case "jobs.failures":
		return fmt.Sprintf(jobs, base, window("period_end_time")) + `SELECT job_id, run_id, result_state, unix_millis(period_end_time) AS ended
FROM completed WHERE failed ORDER BY period_end_time DESC`, nil
	case "queries.summary":
		return fmt.Sprintf(queries, base, window("end_time")) + "SELECT warehouse_id, " + queryMetrics + " FROM statements GROUP BY warehouse_id ORDER BY failed DESC", nil
	case "audit.denied":
		return `SELECT service_name, action_name, count(*) AS attempts, unix_millis(max(event_time)) AS latest
FROM system.access.audit WHERE ` + base + " AND " + window("event_time") + ` AND response.status_code IN (401, 403)
GROUP BY service_name, action_name ORDER BY attempts DESC`, nil
	}
	return "", errors.New("unsupported operations report")
}
