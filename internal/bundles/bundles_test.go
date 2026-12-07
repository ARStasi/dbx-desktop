package bundles

import "testing"

func TestParsePlanOutputJSON(t *testing.T) {
	raw := `{
		"plan": {
			"resources.jobs.daily_etl": {
				"action": "create",
				"new_state": {"value": {"name": "[dev] Daily ETL"}}
			},
			"resources.pipelines.silver_pipe": {
				"action": "update",
				"changes": {"catalog": {}, "libraries": {}}
			},
			"resources.jobs.unchanged_job": {
				"action": "skip"
			}
		}
	}`
	changes := ParsePlanOutput(raw)
	if len(changes) != 2 {
		t.Fatalf("expected 2 non-skip changes, got %d: %+v", len(changes), changes)
	}
	if changes[0].Action != "create" || changes[0].ResourceType != "jobs" || changes[0].ResourceKey != "daily_etl" {
		t.Fatalf("unexpected first change: %+v", changes[0])
	}
	if changes[1].Action != "update" || changes[1].ResourceType != "pipelines" {
		t.Fatalf("unexpected second change: %+v", changes[1])
	}
}

func TestParsePlanOutputTextFallback(t *testing.T) {
	raw := `
  + resources.jobs.new_job
  ~ resources.pipelines.etl_pipe
  - resources.jobs.old_job
`
	changes := ParsePlanOutput(raw)
	if len(changes) != 3 {
		t.Fatalf("expected 3 text changes, got %d: %+v", len(changes), changes)
	}
	if changes[0].Action != "create" || changes[1].Action != "update" || changes[2].Action != "delete" {
		t.Fatalf("unexpected actions: %+v", changes)
	}
	sum := summarizeChanges(changes)
	if sum != "Plan: 1 to create, 1 to update, 1 to delete." {
		t.Fatalf("unexpected summary: %s", sum)
	}
}
