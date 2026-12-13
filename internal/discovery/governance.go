package discovery

import (
	"errors"
	"fmt"
	"strconv"
	"time"

	"dbx-desktop/internal/sqlexec"
)

type Grant struct {
	Principal     string `json:"principal"`
	Privilege     string `json:"privilege"`
	InheritedFrom string `json:"inheritedFrom"`
}

type GrantScope struct {
	Kind          string  `json:"kind"`
	Name          string  `json:"name"`
	Owner         string  `json:"owner"`
	Grants        []Grant `json:"grants"`
	Complete      bool    `json:"complete"`
	Authoritative bool    `json:"authoritative"`
	FetchedAt     int64   `json:"fetchedAt"`
}

type GrantReport struct {
	Scopes []GrantScope `json:"scopes"`
	Policy bool         `json:"policy"`
}

type Membership struct {
	Groups    []string `json:"groups"`
	Complete  bool     `json:"complete"`
	FetchedAt int64    `json:"fetchedAt"`
}

type EvidenceRequest struct {
	Identity  Identity `json:"identity"`
	Location  Location `json:"location"`
	TableID   string   `json:"tableId"`
	Metastore string   `json:"metastore"`
	From      string   `json:"from"`
	Until     string   `json:"until"`
	Kind      string   `json:"kind"`
	JobID     string   `json:"jobId"`
	Page      int      `json:"page"`
}

type Observation struct {
	Source     string `json:"source"`
	Target     string `json:"target"`
	Entity     string `json:"entity"`
	EntityID   string `json:"entityId"`
	RunID      string `json:"runId"`
	State      string `json:"state"`
	Owner      string `json:"owner"`
	ObservedAt int64  `json:"observedAt"`
}
type EvidencePage struct {
	Observations []Observation `json:"observations"`
	FetchedAt    int64         `json:"fetchedAt"`
	DBUs         string        `json:"dbus"`
	More         bool          `json:"more"`
	Partial      bool          `json:"partial"`
}

// EvidenceSQL never accepts a statement from the caller. Warehouse queries
// only touch system tables, with values passed separately as typed markers.
func EvidenceSQL(q EvidenceRequest, now time.Time) (string, []sqlexec.Parameter, error) {
	if err := q.Location.Validate(true); err != nil {
		return "", nil, err
	}
	from, e1 := time.Parse(time.DateOnly, q.From)
	until, e2 := time.Parse(time.DateOnly, q.Until)
	if e1 != nil || e2 != nil || !from.Before(until) || until.After(now.UTC().Truncate(24*time.Hour).Add(24*time.Hour)) || until.Sub(from) > 90*24*time.Hour || q.Page < 0 || q.Page > 9 {
		return "", nil, errors.New("Choose 1–90 UTC days, no later than today. Each investigation supports up to ten pages.")
	}
	if q.Identity.User == "" || q.Identity.WorkspaceID == "" || q.Metastore == "" || q.TableID == "" {
		return "", nil, errors.New("Verify the workspace, table and metastore first.")
	}
	params := []sqlexec.Parameter{
		{Name: "workspace", Type: "STRING", Value: q.Identity.WorkspaceID},
		{Name: "start", Type: "BIGINT", Value: strconv.FormatInt(from.UnixMilli(), 10)},
		{Name: "end", Type: "BIGINT", Value: strconv.FormatInt(until.UnixMilli(), 10)},
	}
	if q.Kind == "cost" {
		n, err := strconv.ParseInt(q.JobID, 10, 64)
		if err != nil || n <= 0 || strconv.FormatInt(n, 10) != q.JobID {
			return "", nil, errors.New("Choose a verified job.")
		}
		params = append(params, sqlexec.Parameter{Name: "job", Type: "STRING", Value: q.JobID})
		return `WITH facts AS (
 SELECT usage_quantity FROM system.billing.usage
 WHERE workspace_id = :workspace AND usage_metadata.job_id = :job AND usage_unit = 'DBU'
 AND usage_start_time >= timestamp_millis(:start) AND usage_start_time < timestamp_millis(:end)
 QUALIFY row_number() OVER (PARTITION BY record_id ORDER BY ingestion_date DESC) = 1
)
SELECT sum(usage_quantity) AS job_dbus FROM facts`, params, nil
	}
	params = append(params, sqlexec.Parameter{Name: "object", Type: "STRING", Value: q.Location.FullName()})
	period := `workspace_id = :workspace
 AND event_time >= timestamp_millis(:start) AND event_time < timestamp_millis(:end)`
	if q.Kind == "audit" {
		return `SELECT action_name, user_identity.email, response.status_code, unix_millis(event_time)
FROM system.access.audit
WHERE ` + period + `
 AND service_name = 'unityCatalog'
 AND action_name IN ('updatePermissions','updateTable','updatePermissionsOnSecurable','grantPermissions','revokePermissions')
 AND coalesce(request_params['full_name_arg'], request_params['securable_full_name'], request_params['name']) = :object
ORDER BY event_time DESC LIMIT 50`, params, nil
	}
	if q.Kind != "lineage" {
		return "", nil, errors.New("Unknown source.")
	}
	params = append(params, sqlexec.Parameter{Name: "metastore", Type: "STRING", Value: q.Metastore})
	return `SELECT source_table_full_name, target_table_full_name, entity_type, entity_id, entity_run_id,
 unix_millis(max(event_time)) AS latest
FROM system.access.table_lineage
WHERE ` + period + `
 AND metastore_id = :metastore AND direct_access = true
 AND (source_table_full_name = :object OR target_table_full_name = :object)
GROUP BY ALL
ORDER BY latest DESC, 1, 2, 3, 4, 5
` + fmt.Sprintf("LIMIT 21 OFFSET %d", q.Page*20), params, nil
}
