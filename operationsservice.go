package main

import (
	"context"
	"errors"
	"strings"
	"time"

	"dbx-desktop/internal/access"
	"dbx-desktop/internal/insights"
	"dbx-desktop/internal/sqlexec"
)

// The reporting principal is distinct from the workspaces covered by a report.
type OperationsIdentity struct {
	Profile     string `json:"profile"`
	User        string `json:"user"`
	WorkspaceID string `json:"workspaceId"`
}

func (who OperationsIdentity) verified(ctx context.Context, ws *WorkspaceService) (*apiClients, error) {
	if strings.TrimSpace(who.Profile) == "" || strings.TrimSpace(who.User) == "" || strings.TrimSpace(who.WorkspaceID) == "" {
		return nil, errors.New("connect a workspace and verify its identity before reporting")
	}
	return ws.verifiedClient(ctx, who.Profile, who.User, who.WorkspaceID, "insights")
}

// OperationsWarehouses observes state without starting compute.
func (s *InsightsService) OperationsWarehouses(ctx context.Context, who OperationsIdentity) ([]Warehouse, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	c, err := who.verified(ctx, s.ws)
	if err != nil {
		return nil, err
	}
	list, err := warehouses(ctx, c)
	if err != nil {
		return nil, errors.New("Warehouse state unavailable. Check access and retry.")
	}
	return list, nil
}

// RunOperations runs exactly one predefined aggregate on the selected warehouse.
// Each source can finish, fail, or be cancelled independently via Wails context.
func (s *InsightsService) RunOperations(ctx context.Context, who OperationsIdentity, warehouseID, metric string, scope insights.OperationsScope, approved bool) (InsightResult, error) {
	if !approved || strings.TrimSpace(warehouseID) == "" {
		return InsightResult{}, errors.New("review the selected warehouse and scope before running")
	}
	statement, err := insights.OperationsSQL(metric, scope, time.Now())
	if err != nil {
		return InsightResult{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	c, err := who.verified(ctx, s.ws)
	if err != nil {
		return InsightResult{}, err
	}
	wh, err := c.warehouses.GetById(ctx, warehouseID)
	if err != nil || wh.Id != warehouseID || wh.State != "RUNNING" {
		return InsightResult{}, errors.New("Choose a running SQL warehouse. Start it in SQL and refresh warehouse state if needed.")
	}
	meta, err := s.ws.store.Meta(who.Profile)
	if err != nil {
		return InsightResult{}, err
	}
	if s.ws.pool.connected(who.Profile, who.User) != c {
		return InsightResult{}, errors.New("Workspace disconnected before execution.")
	}
	res := sqlexec.RunWithOptions(ctx, c.api, warehouseID, statement, sqlexec.Options{RowLimit: meta.Execution.RowLimit})
	switch {
	case ctx.Err() == context.DeadlineExceeded:
		return InsightResult{}, errors.New("Report timed out after two minutes. Retry or narrow the selection.")
	case access.IsPermissionError(res.Error):
		return InsightResult{}, errors.New("Access denied. Check SELECT and USE permissions for the report source.")
	case res.Status == "CANCELED":
		return InsightResult{}, errors.New("Report cancelled.")
	case res.Status != "SUCCEEDED":
		return InsightResult{}, errors.New("Report unavailable. Check the warehouse, system table availability and your access.")
	}
	return InsightResult{ID: metric, SQL: statement, Result: res}, nil
}
