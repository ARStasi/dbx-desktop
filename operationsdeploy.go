package main

import (
	"cmp"
	"context"
	"slices"
	"time"
)

// DeploymentContext contains only local events with an exact, active
// profile, workspace and principal match. It does not infer job ownership.
type DeploymentContext struct {
	Project string `json:"project"`
	Stage   string `json:"stage"`
	At      int64  `json:"at"`
}

func (s *ProjectService) RecentDeployments(ctx context.Context, who OperationsIdentity) ([]DeploymentContext, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if _, err := who.verified(ctx, s.ws); err != nil {
		return nil, err
	}
	prefs, err := s.ws.store.Projects()
	if err != nil {
		return nil, err
	}
	var out []DeploymentContext
	cutoff := time.Now().UTC().Truncate(24*time.Hour).AddDate(0, 0, -35).UnixMilli()
	for _, project := range prefs.Projects {
		for stage, profile := range project.StageProfiles {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if profile != who.Profile {
				continue
			}
			for _, e := range s.history(project.ID, stage) {
				if recentDeployment(e, who, stage, cutoff) {
					out = append(out, DeploymentContext{project.Name, stage, e.At})
				}
			}
		}
	}
	slices.SortFunc(out, func(a, b DeploymentContext) int { return cmp.Compare(b.At, a.At) })
	return out, nil
}

func recentDeployment(event CheckEvent, who OperationsIdentity, stage string, cutoff int64) bool {
	return event.Name == "@deploy" && event.Status == "passed" && event.At >= cutoff &&
		who.WorkspaceID != "" && who.User != "" && who.Profile != "" &&
		event.Profile == who.Profile && event.WorkspaceID == who.WorkspaceID && event.Actor == who.User && event.Stage == stage
}
