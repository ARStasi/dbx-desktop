package main

import (
	"context"
	"testing"
	"time"

	"dbx-desktop/internal/insights"
)

// A nil workspace service would panic on any attempt to connect.
func TestOperationsRejectUnknownScopeBeforeConnecting(t *testing.T) {
	s := &InsightsService{}
	now := time.Now().UTC()
	scope := insights.OperationsScope{IDs: []string{"11"}, From: now.AddDate(0, 0, -7).Format(time.DateOnly), Until: now.Format(time.DateOnly)}
	for _, who := range []OperationsIdentity{{}, {Profile: "p", WorkspaceID: "11"}, {Profile: "p", User: "u"}, {User: "u", WorkspaceID: "11"}} {
		if _, err := s.RunOperations(context.Background(), who, "wh", "jobs", scope, true); err == nil {
			t.Fatal("ran under unknown identity")
		}
		if _, err := (&ProjectService{}).RecentDeployments(context.Background(), who); err == nil {
			t.Fatal("deployment history under unknown identity")
		}
	}
	who := OperationsIdentity{Profile: "p", WorkspaceID: "11", User: "u"}
	if _, err := s.RunOperations(context.Background(), who, "wh", "jobs", scope, false); err == nil {
		t.Fatal("ran without explicit approval")
	}
	scope.IDs = nil
	if _, err := s.RunOperations(context.Background(), who, "wh", "jobs", scope, true); err == nil {
		t.Fatal("ran an unscoped query")
	}
}

func TestPrivateOperationsNotification(t *testing.T) {
	s, n := testDesktop(t)
	n.allowed = false
	if s.NotifyIncident() == nil || len(n.sent) != 0 {
		t.Fatal("sent without permission")
	}
	n.allowed = true
	if err := s.NotifyIncident(); err != nil {
		t.Fatal(err)
	}
	if len(n.sent) != 1 || n.sent[0].Data["kind"] != "operations" || n.sent[0].Data["profile"] != "operations" || n.sent[0].Data["path"] != "incidents" {
		t.Fatal("notification must only open operations")
	}
}

func TestOperationsDeploymentContextIsLocalAndScoped(t *testing.T) {
	who := OperationsIdentity{Profile: "a", User: "alice", WorkspaceID: "11"}
	e := CheckEvent{At: 200, Name: "@deploy", Status: "passed", Profile: "a", Actor: "alice", WorkspaceID: "11", Stage: "staging"}
	if !recentDeployment(e, who, "staging", 100) {
		t.Fatal("lost verified deployment")
	}
	if recentDeployment(e, who, "prod", 100) || recentDeployment(e, who, "staging", 201) {
		t.Error("mismatched stage or time")
	}
	for _, mutate := range []func(*CheckEvent){
		func(x *CheckEvent) { x.Status = "unverified" },
		func(x *CheckEvent) { x.Actor = "bob" },
		func(x *CheckEvent) { x.WorkspaceID = "22" },
		func(x *CheckEvent) { x.Name = "pytest" },
	} {
		stale := e
		mutate(&stale)
		if recentDeployment(stale, who, "staging", 100) {
			t.Fatalf("included mismatched event %+v", stale)
		}
	}
}
