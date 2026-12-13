package main

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"dbx-desktop/internal/discovery"
	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/sqlexec"
	"github.com/databricks/databricks-sdk-go/service/catalog"
)

// DiscoveryPage loads one scope at a time, from catalogs through schemas to
// tables. Table-level scope requests tags separately, so lack of tag access
// never prevents opening a dataset.
func (s *WorkspaceService) DiscoveryPage(ctx context.Context, id discovery.Identity, scope discovery.Location, token string) (discovery.Page, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	var page discovery.Page
	c, err := s.verifiedClient(ctx, id.Profile, id.User, id.WorkspaceID, "data")
	if err != nil {
		return page, err
	}
	meta, err := s.store.Meta(id.Profile)
	if err != nil {
		return page, err
	}
	prefs, err := s.store.Catalogs(id.Profile)
	if err != nil {
		return page, err
	}
	page, err = discovery.Fetch(ctx, c.api, id.WorkspaceID, scope, token, meta, prefs)
	if err != nil {
		return page, errors.New(cleanErr(err))
	}
	return page, nil
}

func (s *WorkspaceService) discoveryTable(ctx context.Context, id discovery.Identity, l discovery.Location) (*apiClients, discovery.Table, settings.WorkspaceMeta, error) {
	var t discovery.Table
	var meta settings.WorkspaceMeta
	if err := l.Validate(true); err != nil {
		return nil, t, meta, err
	}
	c, err := s.verifiedClient(ctx, id.Profile, id.User, id.WorkspaceID, "data")
	if err != nil {
		return nil, t, meta, err
	}
	meta, err = s.store.Meta(id.Profile)
	if err != nil {
		return nil, t, meta, err
	}
	prefs, err := s.store.Catalogs(id.Profile)
	if err != nil {
		return nil, t, meta, err
	}
	if !discovery.Visible(l.Catalog, meta, prefs) {
		return nil, t, meta, errors.New("This catalog is hidden in workspace settings.")
	}
	info, err := c.tables.Get(ctx, catalog.GetTableRequest{FullName: l.FullName(), IncludeBrowse: true})
	if err != nil {
		return nil, t, meta, errors.New(cleanErr(err))
	}
	t = discovery.Describe(*info)
	if t.Location != l {
		return nil, t, meta, errors.New("The dataset changed. Search again to refresh its location.")
	}
	return c, t, meta, nil
}

func (s *WorkspaceService) DiscoveryTable(ctx context.Context, id discovery.Identity, l discovery.Location) (discovery.Table, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	_, t, _, err := s.discoveryTable(ctx, id, l)
	return t, err
}

// DiscoveryPlan only returns text. Execution always regenerates the statement
// from authoritative metadata, never running arbitrary caller-supplied SQL.
func (s *WorkspaceService) DiscoveryPlan(ctx context.Context, id discovery.Identity, a discovery.Analysis) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	_, t, meta, err := s.discoveryTable(ctx, id, a.Location)
	if err != nil {
		return "", err
	}
	return discovery.Statement(t, a, meta.Execution.RowLimit)
}

type DataApproval struct {
	WarehouseID string `json:"warehouseId"`
	ReviewedSQL string `json:"reviewedSql"`
	AllowStart  bool   `json:"allowStart"`
}

func (s *WorkspaceService) RunDiscovery(ctx context.Context, id discovery.Identity, a discovery.Analysis, approval DataApproval) (sqlexec.Result, error) {
	var result sqlexec.Result
	if approval.WarehouseID == "" || strings.ContainsAny(approval.WarehouseID, "/?#%") || approval.ReviewedSQL == "" || id.WorkspaceID == "" {
		return result, errors.New("Verify the workspace, select a warehouse and review the SQL first.")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	c, t, meta, err := s.discoveryTable(ctx, id, a.Location)
	if err != nil {
		return result, err
	}
	if slices.Contains(meta.Visibility.HiddenViews, "sql") {
		return result, errors.New("SQL is hidden for this workspace.")
	}
	stmt, err := discovery.Statement(t, a, meta.Execution.RowLimit)
	if err != nil {
		return result, err
	}
	if approval.ReviewedSQL != stmt {
		return result, errors.New("The plan changed. Review the SQL again.")
	}
	wh, err := c.warehouses.GetById(ctx, approval.WarehouseID)
	if err != nil {
		return result, errors.New(cleanErr(err))
	}
	if wh.Id != approval.WarehouseID || wh.State != "RUNNING" && !approval.AllowStart {
		return result, errors.New("Warehouse state changed. Review compute and approve startup before running.")
	}
	if s.pool.connected(id.Profile, id.User) != c {
		return result, errors.New("Workspace disconnected.")
	}
	result = sqlexec.RunWithOptions(ctx, c.api, approval.WarehouseID, stmt, sqlexec.Options{RowLimit: meta.Execution.RowLimit})
	if result.Error != "" {
		result.Error = cleanErr(errors.New(result.Error))
	}
	return result, nil
}
