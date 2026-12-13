package main

import (
	"context"
	"dbx-desktop/internal/discovery"
	"dbx-desktop/internal/settings"
	"testing"
	"time"
)

func TestImportDirectServiceDenial(t *testing.T) {
	svc := &WorkspaceService{store: settings.New(t.TempDir() + "/dbx.json")}
	id := discovery.Identity{Profile: "dev", User: "pat", WorkspaceID: "42"}
	if err := svc.store.SetMeta(id.Profile, settings.WorkspaceMeta{Security: settings.SecurityPrefs{Level: "read-only"}}); err != nil {
		t.Fatal(err)
	}
	approval := ImportApproval{Confirmed: true}
	ctx := context.Background()
	if err := svc.UploadImport(ctx, id, "/local/file.csv", "/Volumes/dev/shared/load/file.csv", approval); err == nil {
		t.Fatal("read-only upload accepted")
	}
	review := ImportReview{Ticket: "once"}
	svc.imports = map[string]pendingImport{"once": {identity: id, request: discovery.Import{Action: "create"}, review: review, expiry: time.Now().Add(time.Minute)}}
	if _, err := svc.SubmitImport(ctx, id, review, approval); err == nil {
		t.Fatal("read-only submission accepted")
	}
	if len(svc.imports) > 0 {
		t.Fatal("review can be replayed")
	}
}
