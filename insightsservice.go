package main

import (
	"context"
	"errors"
	"sync"

	"dbx-desktop/internal/access"
	"dbx-desktop/internal/insights"
	"dbx-desktop/internal/sqlexec"
)

// InsightParams is what the user chooses in the Insights view.
type InsightParams struct {
	Days int `json:"days"`
	// AllWorkspaces includes every workspace whose system table rows the
	// user can read, instead of only the active one.
	AllWorkspaces bool `json:"allWorkspaces"`
	Mine          bool `json:"mine"`
}

// InsightResult is one report's statement and outcome.
type InsightResult struct {
	ID     string         `json:"id"`
	SQL    string         `json:"sql"`
	Result sqlexec.Result `json:"result"`
	// AccessChanged is set when the report failed for lack of access and
	// the app now hides what depends on it. The UI reloads capabilities.
	AccessChanged bool `json:"accessChanged"`
}

// InsightsService runs the Insights reports over system tables.
type InsightsService struct {
	ws     *WorkspaceService
	pool   *clientPool
	access *AccessService

	mu      sync.Mutex
	running map[string]context.CancelFunc
}

// NewInsightsService shares the workspace clients and access checks.
func NewInsightsService(ws *WorkspaceService, acc *AccessService) *InsightsService {
	return &InsightsService{ws: ws, pool: ws.pool, access: acc, running: map[string]context.CancelFunc{}}
}

// insightFeature maps a report to the feature that gates it.
func insightFeature(id string) string {
	switch id {
	case insights.CostDaily, insights.CostTop:
		return access.FeatureInsightsCost
	case insights.QueriesSummary, insights.QueriesSlowest, insights.QueriesFailed:
		return access.FeatureInsightsQueries
	case insights.JobsReliability:
		return access.FeatureInsightsJobs
	case insights.AuditChanges, insights.AuditDenied:
		return access.FeatureInsightsAudit
	}
	return ""
}

// params fills in what the user's access allows: list prices, job names,
// and the workspace filter.
func (s *InsightsService) params(profile string, p InsightParams) (insights.Params, Capabilities, error) {
	caps, err := s.access.Capabilities(profile, false)
	if err != nil {
		return insights.Params{}, caps, err
	}
	out := insights.Params{
		Days:     p.Days,
		Mine:     p.Mine,
		Prices:   caps.table(access.ListPrices) != access.No,
		JobNames: caps.table(access.Jobs) != access.No,
	}
	if !p.AllWorkspaces {
		if caps.WorkspaceID == "" || caps.AuthError != "" {
			return insights.Params{}, caps, errors.New("Cannot verify this workspace. Check access or explicitly choose All workspaces.")
		}
		out.WorkspaceID = caps.WorkspaceID
	}
	return out, caps, nil
}

// InsightSQL returns a report's statement without running it, for opening
// in the SQL scratchpad.
func (s *InsightsService) InsightSQL(profile, id string, p InsightParams) (string, error) {
	ip, _, err := s.params(profile, p)
	if err != nil {
		return "", err
	}
	return insights.Build(id, ip)
}

// RunInsight runs one report on a warehouse. runID lets CancelInsight stop it.
func (s *InsightsService) RunInsight(profile, id, warehouseID string, p InsightParams, runID string) InsightResult {
	out := InsightResult{ID: id, Result: emptyResult("")}
	ip, caps, err := s.params(profile, p)
	if err != nil {
		out.Result = emptyResult(cleanErr(err))
		return out
	}
	if f := insightFeature(id); f == "" || !caps.Has(f) {
		out.Result = emptyResult("You do not have access to this report.")
		return out
	}
	if out.SQL, err = insights.Build(id, ip); err != nil {
		out.Result = emptyResult(err.Error())
		return out
	}
	if warehouseID == "" {
		out.Result = emptyResult("Choose a SQL warehouse first.")
		return out
	}
	c, err := s.pool.get(profile)
	if err != nil {
		out.Result = emptyResult(cleanErr(err))
		return out
	}

	ctx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.running[runID] = cancel
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.running, runID)
		s.mu.Unlock()
		cancel()
	}()

	out.Result = sqlexec.Run(ctx, c.api, warehouseID, out.SQL)
	if out.Result.Status == "FAILED" {
		raw := out.Result.Error
		out.Result.Error = cleanErr(errors.New(raw))
		if access.IsPermissionError(raw) {
			// Prefer the table the error names, so a refused price lookup does
			// not also hide the usage it was joined to.
			tables := access.TablesIn(raw)
			if len(tables) == 0 {
				tables = access.TablesIn(out.SQL)
			}
			out.AccessChanged = s.access.markDenied(profile, tables, "A query was refused: you do not have SELECT on this table.")
		}
	}
	return out
}

// CancelInsight stops a running report.
func (s *InsightsService) CancelInsight(runID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if cancel, ok := s.running[runID]; ok {
		cancel()
	}
}
