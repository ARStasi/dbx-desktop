package main

import (
	"context"
	"dbx-desktop/internal/discovery"
	"os"
	"path/filepath"
	"testing"
)

func TestWorkbookFileConflictAndVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.dbxbook")
	f, err := saveBook(WorkbookFile{Path: path, Content: `{"version":1}`}, true)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte(`{"version":2}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = saveBook(f, false); err == nil {
		t.Fatal("overwrote externally modified workbook")
	}
	newer, _ := readWorkbook(path)
	if _, err = saveBook(newer, false); err == nil {
		t.Fatal("overwrote unknown version")
	}
	newer.Content = f.Content
	for _, as := range []bool{false, true} {
		if _, err = saveBook(newer, as); err == nil {
			t.Fatal("downgraded an existing newer version")
		}
	}
	if _, err = (&WorkspaceService{}).RunWorkbook(context.Background(), WorkbookQuery{Statement: "SELECT 1"}); err == nil {
		t.Fatal("unapproved query allowed")
	}
}

func TestRecentBooksScopedToSelectionAndUser(t *testing.T) {
	var s SQLService
	path := filepath.Join(t.TempDir(), "test.dbxbook")
	_, err := saveBook(WorkbookFile{Path: path, Content: `{"version":1}`}, true)
	if err != nil {
		t.Fatal(err)
	}
	id := discovery.Identity{Profile: "test", User: "reader", WorkspaceID: "123"}
	if _, err := s.OpenWorkbook(id, path); err == nil {
		t.Fatal("reopened an unselected file")
	}
	s.rememberBook(id, path)
	if f, err := s.OpenWorkbook(id, path); err != nil || f.Path != path {
		t.Fatal(f, err)
	}
	if len(s.RecentWorkbooks(id)) != 1 {
		t.Fatal("duplicate recent")
	}
	id.User = "other"
	if _, err := s.OpenWorkbook(id, path); err == nil {
		t.Fatal("crossed identities")
	}
}
