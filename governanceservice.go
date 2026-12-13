package main

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"dbx-desktop/internal/discovery"
	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/sqlexec"
	"github.com/databricks/databricks-sdk-go/service/catalog"
	"github.com/databricks/databricks-sdk-go/service/iam"
	"github.com/databricks/databricks-sdk-go/service/jobs"
)

func (s *WorkspaceService) VisibleGrants(ctx context.Context, id discovery.Identity, l discovery.Location) (discovery.GrantReport, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	var report discovery.GrantReport
	c, t, _, err := s.discoveryTable(ctx, id, l)
	if err != nil {
		return report, err
	}
	report.Policy = t.Policy
	report.Scopes = []discovery.GrantScope{{Kind: "catalog", Name: l.Catalog}, {Kind: "schema", Name: l.Catalog + "." + l.Schema}, {Kind: "table", Name: l.FullName(), Owner: t.Owner}}
	var wg sync.WaitGroup
	for i := range report.Scopes {
		scope := &report.Scopes[i]
		wg.Go(func() {
			defer func() { scope.FetchedAt = time.Now().UnixMilli() }()
			switch scope.Kind {
			case "catalog":
				if object, err := c.catalogs.GetByName(ctx, scope.Name); err == nil && object.Name == scope.Name {
					scope.Owner = object.Owner
				}
			case "schema":
				if object, err := c.schemas.GetByFullName(ctx, scope.Name); err == nil && object.FullName == scope.Name {
					scope.Owner = object.Owner
				}
			}
			token := ""
			for page := 0; page < 8; page++ {
				r, e := c.grants.GetEffective(ctx, catalog.GetEffectiveRequest{SecurableType: scope.Kind, FullName: scope.Name, MaxResults: 200, PageToken: token})
				if e != nil {
					return
				}
				for _, a := range r.PrivilegeAssignments {
					for _, p := range a.Privileges {
						scope.Grants = append(scope.Grants, discovery.Grant{Principal: a.Principal, Privilege: string(p.Privilege), InheritedFrom: p.InheritedFromName})
					}
				}
				if r.NextPageToken == "" {
					scope.Complete = true
					// Exhausting pagination alone does not establish full grant visibility.
					scope.Authoritative = scope.Owner == id.User && !t.BrowseOnly
					return
				}
				if token == r.NextPageToken {
					return
				}
				token = r.NextPageToken
			}
		})
	}
	wg.Wait()
	if s.pool.connected(id.Profile, id.User) != c {
		return discovery.GrantReport{}, errors.New("Workspace disconnected.")
	}
	return report, nil
}

// Membership is evidence returned by the investigator's own SCIM session.
// Missing or omitted groups are unknown. They do not prove non-membership.
func (s *WorkspaceService) PrincipalGroups(ctx context.Context, id discovery.Identity, kind, name string) (discovery.Membership, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	var m discovery.Membership
	c, err := s.verifiedClient(ctx, id.Profile, id.User, id.WorkspaceID, "data")
	if err != nil {
		return m, err
	}
	if name == "" || strings.ContainsAny(name, "\r\n\x00\\\"") {
		return m, errors.New("Choose a directory entry.")
	}
	filter := func(field string) string { return fmt.Sprintf(`%s eq "%s"`, field, name) }
	var groups []iam.ComplexValue
	switch kind {
	case "user":
		if name == id.User {
			if me, err := c.me.Me(ctx, iam.MeRequest{}); err == nil && me.UserName == name {
				groups = me.Groups
			}
		} else {
			it := c.users.List(ctx, iam.ListUsersRequest{Filter: filter("userName"), Attributes: "userName,groups", Count: 2})
			if it.HasNext(ctx) {
				if u, err := it.Next(ctx); err == nil && u.UserName == name && !it.HasNext(ctx) {
					groups = u.Groups
				}
			}
		}
	case "group":
		it := c.groups.List(ctx, iam.ListGroupsRequest{Filter: filter("displayName"), Attributes: "displayName,groups", Count: 2})
		if it.HasNext(ctx) {
			if g, err := it.Next(ctx); err == nil && g.DisplayName == name && !it.HasNext(ctx) {
				groups = g.Groups
			}
		}
	case "service_principal":
		it := c.servicePrincipals.List(ctx, iam.ListServicePrincipalsRequest{Filter: filter("applicationId"), Attributes: "applicationId,groups", Count: 2})
		if it.HasNext(ctx) {
			if p, err := it.Next(ctx); err == nil && p.ApplicationId == name && !it.HasNext(ctx) {
				groups = p.Groups
			}
		}
	default:
		return m, errors.New("Unknown principal kind.")
	}
	m.Complete = groups != nil
	for _, g := range groups {
		if g.Display != "" {
			m.Groups = append(m.Groups, g.Display)
		} else {
			m.Complete = false
		}
	}
	m.FetchedAt = time.Now().UnixMilli()
	return m, nil
}

func (s *WorkspaceService) EvidencePlan(q discovery.EvidenceRequest) (string, error) {
	sql, _, err := discovery.EvidenceSQL(q, time.Now())
	return sql, err
}

func (s *WorkspaceService) ReadEvidence(ctx context.Context, q discovery.EvidenceRequest, approval DataApproval) (discovery.EvidencePage, error) {
	var page discovery.EvidencePage
	stmt, params, err := discovery.EvidenceSQL(q, time.Now())
	if err != nil {
		return page, err
	}
	if approval.ReviewedSQL != stmt || approval.WarehouseID == "" || strings.ContainsAny(approval.WarehouseID, "/\\?#%") {
		return page, errors.New("Review this query and choose a running warehouse.")
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	id := q.Identity
	c, t, meta, err := s.discoveryTable(ctx, id, q.Location)
	if err != nil {
		return page, err
	}
	if t.ID != q.TableID || slices.Contains(meta.Visibility.HiddenViews, "sql") || slices.Contains(meta.Visibility.HiddenViews, "insights") {
		return page, errors.New("Object changed or reports hidden. Check workspace settings.")
	}
	m, err := c.metastores.Current(ctx)
	if err != nil || m.MetastoreId != q.Metastore {
		return page, errors.New("Metastore changed. Recheck access.")
	}
	prefs, err := s.store.Catalogs(id.Profile)
	if err != nil {
		return page, err
	}
	if q.Kind == "cost" {
		n, _ := strconv.ParseInt(q.JobID, 10, 64)
		if slices.Contains(meta.Visibility.HiddenViews, "jobs") {
			return page, errors.New("Jobs are hidden.")
		}
		if j, err := c.jobs.GetByJobId(ctx, n); err != nil || j.JobId != n {
			return page, errors.New("Cannot verify job access.")
		}
	}
	wh, err := c.warehouses.GetById(ctx, approval.WarehouseID)
	if err != nil || wh.Id != approval.WarehouseID || wh.State != "RUNNING" {
		return page, errors.New("Select a running warehouse. This report cannot start compute.")
	}
	if s.pool.connected(id.Profile, id.User) != c {
		return page, errors.New("Disconnected.")
	}
	r := sqlexec.RunWithOptions(ctx, c.api, approval.WarehouseID, stmt, sqlexec.Options{RowLimit: meta.Execution.RowLimit, Parameters: params})
	if r.Status != "SUCCEEDED" {
		return page, errors.New("Report unavailable. Check system table access and warehouse state, then retry.")
	}
	val := func(row []*string, i int) string {
		if len(row) > i && row[i] != nil {
			return *row[i]
		}
		return ""
	}
	page.Partial = r.Truncated
	if q.Kind == "cost" && len(r.Rows) > 0 {
		page.DBUs = val(r.Rows[0], 0)
	}
	lookup := map[string]discovery.Table{q.Location.FullName(): t}
	for i, row := range r.Rows {
		if q.Kind == "audit" {
			ms, _ := strconv.ParseInt(val(row, 3), 10, 64)
			page.Observations = append(page.Observations, discovery.Observation{Source: val(row, 1), Target: t.Location.FullName(), Entity: val(row, 0), State: val(row, 2), ObservedAt: ms})
			continue
		}
		if q.Kind != "lineage" {
			continue
		}
		if i >= 20 {
			// Suppress pagination where filtered rows would disclose a
			// minimum number of restricted neighbors.
			page.More = q.Page < 9 && len(page.Observations) == 20
			page.Partial = true
			break
		}
		source, target := val(row, 0), val(row, 1)
		other := source
		if source == q.Location.FullName() {
			other = target
		} else if target != q.Location.FullName() {
			continue
		}
		o := discovery.Observation{Source: source, Target: target, Entity: val(row, 2)}
		o.ObservedAt, _ = strconv.ParseInt(val(row, 5), 10, 64)
		if other != "" {
			if _, ok := lookup[other]; !ok {
				lookup[other] = visibleNeighbor(ctx, c, other, meta, prefs)
			}
			if lookup[other].Location.Table == "" {
				page.Partial = true
				continue
			}
			o.Owner = lookup[other].Owner
		}
		switch o.Entity {
		case "JOB":
			runID, e := strconv.ParseInt(val(row, 4), 10, 64)
			if e == nil && runID > 0 && !slices.Contains(meta.Visibility.HiddenViews, "jobs") {
				run, e := c.jobs.GetRun(ctx, jobs.GetRunRequest{RunId: runID})
				if e == nil && run.RunId == runID && strconv.FormatInt(run.JobId, 10) == val(row, 3) {
					o.EntityID = val(row, 3)
					o.RunID = val(row, 4)
					if run.State != nil {
						o.State = string(run.State.ResultState)
					}
				}
			}
		case "NOTEBOOK", "DBSQL_QUERY":
			resource, kind := val(row, 3), "queries"
			if o.Entity == "NOTEBOOK" {
				kind = "notebooks"
			}
			if !slices.Contains(meta.Visibility.HiddenViews, kind) && lineageResourceID.MatchString(resource) {
				if _, e := c.workspace.GetPermissionsByWorkspaceObjectTypeAndWorkspaceObjectId(ctx, kind, resource); e == nil {
					o.EntityID = resource
				}
			}
		}
		if o.EntityID == "" && o.Entity != "" {
			o.Entity = ""
			page.Partial = true
		}
		if other == "" && o.EntityID == "" {
			page.Partial = true
			continue
		}
		page.Observations = append(page.Observations, o)
	}
	page.FetchedAt = time.Now().UnixMilli()
	if s.pool.connected(id.Profile, id.User) != c {
		return discovery.EvidencePage{}, errors.New("Workspace disconnected.")
	}
	return page, nil
}

var lineageResourceID = regexp.MustCompile(`^[0-9a-fA-F-]{1,64}$`)

func visibleNeighbor(ctx context.Context, c *apiClients, name string, meta settings.WorkspaceMeta, prefs settings.CatalogPrefs) discovery.Table {
	parts := strings.Split(name, ".")
	if len(parts) != 3 {
		return discovery.Table{}
	}
	l := discovery.Location{Catalog: parts[0], Schema: parts[1], Table: parts[2]}
	if l.Validate(true) != nil || !discovery.Visible(l.Catalog, meta, prefs) {
		return discovery.Table{}
	}
	obj, err := c.tables.Get(ctx, catalog.GetTableRequest{FullName: name, IncludeBrowse: true})
	if err != nil {
		return discovery.Table{}
	}
	t := discovery.Describe(*obj)
	if t.Location != l {
		return discovery.Table{}
	}
	return t
}
