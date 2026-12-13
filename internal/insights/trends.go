package insights

import (
	"errors"
	"fmt"
	"regexp"
)

// Only a key is configurable, never a SQL expression. A missing key stays
// distinct from an actual tag whose value is "Unallocated".
var allocationTag = regexp.MustCompile(`^[A-Za-z0-9_. -]{1,80}$`)

func budgetSQL(priced bool, scope OperationsScope, filter, dates string) (string, error) {
	tag := "CAST(NULL AS STRING)"
	if scope.Tag != "" {
		if !allocationTag.MatchString(scope.Tag) {
			return "", errors.New("use letters, digits, dots, spaces, dashes or underscores in the tag key")
		}
		tag = "nullif(trim(custom_tags['" + scope.Tag + "']), '')"
	}
	header, price, join, units := "", "", "", " AND usage_unit = 'DBU'"
	if priced {
		header, price, join, units = pricesCTE, `,
       sum(u.usage_quantity * p.unit_price) AS usd,
       count_if(p.unit_price IS NULL) AS unpriced`, pricesJoin, ""
	}
	// Retractions and restatements have distinct record IDs. Retain the negative
	// usage and use the historical price applicable when the usage ended.
	return header + fmt.Sprintf(`SELECT u.workspace_id, u.usage_date, u.product, u.allocation, u.resource, u.job_id,
       sum(CASE WHEN u.usage_unit = 'DBU' THEN u.usage_quantity ELSE 0 END) AS dbus,
       unix_millis(max(u.usage_end_time)) AS latest%s
FROM (
 SELECT workspace_id, usage_date, billing_origin_product AS product, %s AS allocation,
        usage_metadata.job_id AS job_id,
        coalesce(usage_metadata.job_id, usage_metadata.warehouse_id, usage_metadata.cluster_id,
                 usage_metadata.dlt_pipeline_id, sku_name) AS resource,
        sku_name, cloud, usage_unit, usage_quantity, usage_end_time
 FROM system.billing.usage
 WHERE %s AND %s%s
 QUALIFY row_number() OVER (PARTITION BY workspace_id, record_id ORDER BY ingestion_date DESC) = 1
) AS u
%sGROUP BY u.workspace_id, u.usage_date, u.product, u.allocation, u.resource, u.job_id
ORDER BY u.usage_date DESC`, price, tag, filter, dates, units, join), nil
}

// Split timeline rows at terminal events: long runs span multiple rows and a
// repaired attempt may reuse the run ID. Never add overlapping task durations.
func attemptsSQL(tasks bool, filter, window string) string {
	source, task, run := "system.lakeflow.job_run_timeline", "CAST(NULL AS STRING)", "src.run_id"
	// Job duration fields can be zero placeholders for multi-task jobs.
	queue := "nullif(queue_duration_seconds, 0)"
	if tasks {
		source, task, run = "system.lakeflow.job_task_run_timeline", "task_key", "job_run_id"
		queue = "CAST(NULL AS BIGINT)"
	}
	return fmt.Sprintf(`WITH segments AS (
 SELECT workspace_id, job_id, %s AS run_id, %s AS task, src.run_id AS attempt_id,
        sha2(to_json(array_sort(compute_ids)), 256) AS compute_hash,
        %s AS queued, nullif(setup_duration_seconds, 0) AS setup,
        nullif(execution_duration_seconds, 0) AS execution,
        period_start_time, period_end_time, result_state,
        count(result_state) OVER (
          PARTITION BY workspace_id, job_id, src.run_id
          ORDER BY period_end_time ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS retry
 FROM %s AS src
 WHERE %s AND %s
)
SELECT workspace_id, job_id, run_id, task, attempt_id, retry, max(result_state) AS outcome,
       max(compute_hash) AS compute_hash, max(queued) * 1000 AS queued,
       max(setup) * 1000 AS setup, max(execution) * 1000 AS execution,
       unix_millis(min(period_start_time)) AS started, unix_millis(max(period_end_time)) AS ended,
       timestampdiff(MILLISECOND, min(period_start_time), max(period_end_time)) AS duration
FROM segments GROUP BY workspace_id, job_id, run_id, task, attempt_id, retry
HAVING count(result_state) > 0 ORDER BY ended DESC`, run, task, queue, source, filter, window)
}

// The warehouse returns a digest only. Literal values never become displayed
// keys or leave the reporting workspace in this report.
func queryTrendsSQL(filter, window string) string {
	return `WITH statements AS (
 SELECT workspace_id, statement_id, compute.warehouse_id AS warehouse_id,
        CASE WHEN length(trim(statement_text)) > 0 THEN
          sha2(trim(regexp_replace(
            regexp_replace(statement_text, r"'(?:''|[^'])*'|\b[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?\b", '?'),
            r'\s+', ' ')), 256) END AS fingerprint,
        execution_status AS outcome, unix_millis(end_time) AS ended, total_duration_ms AS duration,
        waiting_for_compute_duration_ms AS compute_wait, waiting_at_capacity_duration_ms AS capacity_wait,
        execution_duration_ms AS execution, read_bytes
 FROM system.query.history
 WHERE ` + filter + " AND " + window + ` AND execution_status IN ('FINISHED','FAILED','CANCELED')
 QUALIFY row_number() OVER (PARTITION BY workspace_id, statement_id ORDER BY end_time DESC) = 1
)
SELECT * FROM statements ORDER BY ended DESC`
}

// Candidate evidence only. CPU is one utilization signal and incomplete
// telemetry, I/O and memory constraints can all change its interpretation.
func utilizationSQL(filter, window string) string {
	return fmt.Sprintf(`WITH samples AS (
 SELECT workspace_id, cluster_id, COUNT(*) AS samples,
        avg(cpu_user_percent + cpu_system_percent) AS cpu,
        avg(mem_used_percent) AS memory, avg(cpu_wait_percent) AS io_wait,
        unix_millis(MAX(end_time)) AS latest
 FROM system.compute.node_timeline
 WHERE %s AND %s AND NOT driver
   AND cpu_user_percent IS NOT NULL AND cpu_system_percent IS NOT NULL
 GROUP BY workspace_id, cluster_id
 HAVING count(*) >= 60 AND avg(cpu_user_percent + cpu_system_percent) < 10
), owners AS (
 SELECT workspace_id, cluster_id, owned_by
 FROM system.compute.clusters
 WHERE %s
 QUALIFY ROW_NUMBER() OVER (PARTITION BY workspace_id, cluster_id ORDER BY change_time DESC) = 1
)
SELECT s.*, o.owned_by
FROM samples s LEFT JOIN owners o USING (workspace_id, cluster_id)
ORDER BY s.cpu ASC`, filter, window, filter)
}
