package settings

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestRoundTrip(t *testing.T) {
	s := New(filepath.Join(t.TempDir(), "nested", "settings.json"))

	active, ws, err := s.Snapshot()
	if err != nil || active != "" || len(ws) != 0 {
		t.Fatalf("empty store: %q %v %v", active, ws, err)
	}

	m := WorkspaceMeta{Nickname: "Prod", Color: "#FF3621", Prod: true, DefaultVolume: "main.raw.landing"}
	if err := s.SetMeta("prod", m); err != nil {
		t.Fatal(err)
	}
	if err := s.SetActive("prod"); err != nil {
		t.Fatal(err)
	}
	active, ws, err = s.Snapshot()
	if err != nil || active != "prod" || !reflect.DeepEqual(ws["prod"], m) {
		t.Fatalf("after save: %q %v %v", active, ws, err)
	}

	if err := s.Forget("prod"); err != nil {
		t.Fatal(err)
	}
	active, ws, _ = s.Snapshot()
	if active != "" || len(ws) != 0 {
		t.Fatalf("after forget: %q %v", active, ws)
	}
}

func TestDesktopPreferencesPersistAcrossWorkspaceChanges(t *testing.T) {
	p := filepath.Join(t.TempDir(), "settings.json")
	s := New(p)
	defaults, err := s.Desktop()
	if err != nil || !defaults.KeepInTray || defaults.Notifications {
		t.Fatalf("defaults: %+v %v", defaults, err)
	}
	want := DesktopPrefs{KeepInTray: false, Notifications: true}
	if err := s.SetDesktop(want); err != nil {
		t.Fatal(err)
	}
	if err := s.SetMeta("dev", WorkspaceMeta{Nickname: "Dev"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Forget("dev"); err != nil {
		t.Fatal(err)
	}
	got, err := New(p).Desktop()
	if err != nil || got != want {
		t.Fatalf("preferences lost: %+v %v", got, err)
	}
	// An explicit false must stay false, including after reopening the store.
	if err := s.SetDesktop(DesktopPrefs{}); err != nil {
		t.Fatal(err)
	}
	got, err = New(p).Desktop()
	if err != nil || got != (DesktopPrefs{}) {
		t.Fatalf("false preferences lost: %+v %v", got, err)
	}
}

func TestCorruptFileIsAnError(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	os.WriteFile(path, []byte("{not json"), 0o600)
	if _, _, err := New(path).Snapshot(); err == nil {
		t.Fatal("want an error for a corrupt settings file")
	}
}

func TestCloudWatchSurvivesWorkspaceChanges(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	s := New(path)
	if err := s.SetCloudWatch(map[string][]string{"aws": {"east", "west"}, "azure": {"central"}}); err != nil {
		t.Fatal(err)
	}
	if err := s.SetMeta("dev", WorkspaceMeta{Nickname: "Dev"}); err != nil {
		t.Fatal(err)
	}
	if err := s.SetSQL("dev", SQLState{WarehouseID: "wh"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Forget("dev"); err != nil {
		t.Fatal(err)
	}
	watch, err := New(path).CloudWatch()
	if err != nil || len(watch["aws"]) != 2 || len(watch["azure"]) != 1 {
		t.Fatalf("watch preferences lost: %v %v", watch, err)
	}
}

func TestSQLState(t *testing.T) {
	s := New(filepath.Join(t.TempDir(), "settings.json"))
	st, dir, err := s.SQL("dev")
	if err != nil || dir != "" || st.WarehouseID != "" || len(st.Tabs) != 0 {
		t.Fatalf("empty: %+v %q %v", st, dir, err)
	}
	want := SQLState{WarehouseID: "abc", Tabs: []string{"/a.sql", "/b.sql"}, ActiveTab: "/b.sql"}
	if err := s.SetSQL("dev", want); err != nil {
		t.Fatal(err)
	}
	got, _, _ := s.SQL("dev")
	if got.WarehouseID != "abc" || len(got.Tabs) != 2 || got.ActiveTab != "/b.sql" {
		t.Fatalf("got %+v", got)
	}
	// Workspace metadata and SQL state do not overwrite each other.
	if err := s.SetMeta("dev", WorkspaceMeta{Nickname: "Dev"}); err != nil {
		t.Fatal(err)
	}
	got, _, _ = s.SQL("dev")
	if got.WarehouseID != "abc" {
		t.Fatal("SetMeta lost the SQL state")
	}
	if err := s.Forget("dev"); err != nil {
		t.Fatal(err)
	}
	got, _, _ = s.SQL("dev")
	if got.WarehouseID != "" {
		t.Fatal("Forget should drop the SQL state")
	}
}

func TestCatalogPrefs(t *testing.T) {
	s := New(filepath.Join(t.TempDir(), "settings.json"))
	if p, err := s.Catalogs("dev"); err != nil || len(p.Visible) != 0 || p.Current != "" {
		t.Fatalf("empty: %+v %v", p, err)
	}
	want := CatalogPrefs{Visible: []string{"main", "sandbox"}, Current: "sandbox"}
	if err := s.SetCatalogs("dev", want); err != nil {
		t.Fatal(err)
	}
	// Saving scratchpad state leaves catalog preferences alone.
	if err := s.SetSQL("dev", SQLState{WarehouseID: "abc"}); err != nil {
		t.Fatal(err)
	}
	got, _ := s.Catalogs("dev")
	if len(got.Visible) != 2 || got.Visible[1] != "sandbox" || got.Current != "sandbox" {
		t.Fatalf("got %+v", got)
	}
	if err := s.Forget("dev"); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Catalogs("dev"); len(got.Visible) != 0 || got.Current != "" {
		t.Fatalf("after forget: %+v", got)
	}
}

func TestVolumePrefs(t *testing.T) {
	s := New(filepath.Join(t.TempDir(), "settings.json"))
	if p, err := s.Volumes("dev"); err != nil || p.LastPath != "" || len(p.Bookmarks) != 0 {
		t.Fatalf("empty: %+v %v", p, err)
	}
	want := VolumePrefs{
		LastPath:  "/Volumes/main/raw/landing/2026",
		Bookmarks: []string{"/Volumes/main/raw/landing"},
	}
	if err := s.SetVolumes("dev", want); err != nil {
		t.Fatal(err)
	}
	got, err := s.Volumes("dev")
	if err != nil || got.LastPath != want.LastPath || len(got.Bookmarks) != 1 || got.Bookmarks[0] != want.Bookmarks[0] {
		t.Fatalf("got %+v %v", got, err)
	}
	if err := s.Forget("dev"); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Volumes("dev"); got.LastPath != "" || len(got.Bookmarks) != 0 {
		t.Fatalf("after forget: %+v", got)
	}
}

func TestExplorerAndRichWorkspaceMeta(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	s := New(path)

	def, err := s.Explorer()
	if err != nil || def.GroupBy != "group" || def.SortBy != "name" || def.Density != "comfortable" || !def.ShowHost || !def.ShowStatus || def.SidebarCollapsed || def.ShowSubtree || def.ShowDetails || def.ShowTabs {
		t.Fatalf("defaults: %+v %v", def, err)
	}

	m := WorkspaceMeta{
		Nickname:      "EU Finance Prod",
		Color:         "#2272B4",
		Prod:          true,
		Group:         "Finance",
		Description:   "Primary EU finance lakehouse",
		Tags:          []string{"pii", "critical"},
		Attributes:    map[string]string{"environment": "prod", "region": "eu-west", "cloud": "aws"},
		Pinned:        true,
		ManualConnect: true,
		Execution: ExecutionDefaults{
			DefaultWarehouseID: "wh-123",
			DefaultClusterID:   "serverless",
			DefaultCatalog:     "finance_prod",
			DefaultSchema:      "gold",
			RowLimit:           2500,
		},
		Security: SecurityPrefs{
			Level:               "strict",
			ConfirmWrites:       true,
			ConfirmDestructive:  "type-name",
			ConfirmComputeStart: true,
			GenieMode:           "ask",
			HighlightBanner:     true,
			Customized:          true,
		},
		Visibility: VisibilityPrefs{
			HiddenViews:        []string{"insights"},
			HideSystemCatalogs: true,
			HiddenCatalogs:     []string{"sandbox"},
		},
	}
	if err := s.SetMeta("eu-fin", m); err != nil {
		t.Fatal(err)
	}
	if err := s.PatchNavigation("eu-fin", NavigationState{LastView: "sql", Expanded: true, LastUsedAt: 42}); err != nil {
		t.Fatal(err)
	}
	got, err := New(path).Meta("eu-fin")
	if err != nil {
		t.Fatal(err)
	}
	if got.Group != "Finance" || got.Execution.DefaultCatalog != "finance_prod" || got.Navigation.LastView != "sql" || !got.Navigation.Expanded || got.Navigation.LastUsedAt != 42 {
		t.Fatalf("got %+v", got)
	}

	exp := ExplorerPrefs{
		GroupBy:          "attr:region",
		SortBy:           "recent",
		Density:          "compact",
		ShowHost:         false,
		ShowStatus:       true,
		OpenWorkspaces:   []string{"eu-fin", "dev"},
		SplitProfile:     "eu-fin",
		SidebarCollapsed: true,
		ShowSubtree:      true,
		ShowDetails:      true,
		ShowTabs:         true,
	}
	if err := s.SetExplorer(exp); err != nil {
		t.Fatal(err)
	}
	gotExp, err := New(path).Explorer()
	if err != nil || !reflect.DeepEqual(gotExp, exp) {
		t.Fatalf("explorer: got %+v want %+v err %v", gotExp, exp, err)
	}

	// Forgetting a workspace removes it from OpenWorkspaces and SplitProfile too.
	if err := s.Forget("eu-fin"); err != nil {
		t.Fatal(err)
	}
	gotExp, _ = New(path).Explorer()
	if len(gotExp.OpenWorkspaces) != 1 || gotExp.OpenWorkspaces[0] != "dev" || gotExp.SplitProfile != "" {
		t.Fatalf("after forget explorer: %+v", gotExp)
	}
}

func TestHierarchicalGroupManagement(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	s := New(path)

	if got := NormalizeGroupPath("  Core Datalake / Prod / "); got != "Core Datalake/Prod" {
		t.Fatalf("NormalizeGroupPath: got %q", got)
	}
	if got := ParentGroupPath("Core Datalake/Prod"); got != "Core Datalake" {
		t.Fatalf("ParentGroupPath: got %q", got)
	}
	if got := ParentGroupPath("Core Datalake"); got != "" {
		t.Fatalf("ParentGroupPath top-level: got %q", got)
	}

	// Start with flat list mode and create nested groups; GroupBy should auto-switch to "group".
	if err := s.SetExplorer(ExplorerPrefs{GroupBy: "none", SubGroupBy: "attr:environment", SidebarWidth: 320}); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateGroup("Core Datalake / Prod", "#FF3621"); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateGroup("Marketing Datalake", "#00A972"); err != nil {
		t.Fatal(err)
	}

	exp, err := s.Explorer()
	if err != nil {
		t.Fatal(err)
	}
	if exp.GroupBy != "group" || exp.SubGroupBy != "attr:environment" || exp.SidebarWidth != 320 {
		t.Fatalf("explorer after create: %+v", exp)
	}
	wantGroups := []string{"Core Datalake", "Core Datalake/Prod", "Marketing Datalake"}
	if !reflect.DeepEqual(exp.CustomGroups, wantGroups) {
		t.Fatalf("CustomGroups = %v, want %v", exp.CustomGroups, wantGroups)
	}
	if exp.GroupColors["Core Datalake/Prod"] != "#FF3621" || exp.GroupColors["Marketing Datalake"] != "#00A972" {
		t.Fatalf("GroupColors = %v", exp.GroupColors)
	}

	// Assign workspaces to groups and collapse one.
	if err := s.AssignGroup([]string{"core-prod"}, "Core Datalake / Prod"); err != nil {
		t.Fatal(err)
	}
	if err := s.AssignGroup([]string{"core-dev"}, "Core Datalake/Dev"); err != nil {
		t.Fatal(err)
	}
	if err := s.AssignGroup([]string{"mkt-prod"}, "Marketing Datalake"); err != nil {
		t.Fatal(err)
	}
	exp, _ = s.Explorer()
	exp.CollapsedGroups = []string{"group:core datalake", "group:core datalake/prod"}
	if err := s.SetExplorer(exp); err != nil {
		t.Fatal(err)
	}

	// Reorder top-level groups.
	if err := s.ReorderGroups([]string{"Marketing Datalake", "Core Datalake"}); err != nil {
		t.Fatal(err)
	}
	exp, _ = s.Explorer()
	if exp.CustomGroups[0] != "Marketing Datalake" || exp.CustomGroups[1] != "Core Datalake" {
		t.Fatalf("ReorderGroups failed: %v", exp.CustomGroups)
	}

	// Cannot move a group inside itself.
	if err := s.RenameGroup("Core Datalake", "Core Datalake/Nested"); err == nil {
		t.Fatal("expected error when renaming group into its own descendant")
	}

	// Rename parent group -> updates workspaces, subgroups, colors, and collapsed IDs.
	if err := s.RenameGroup("Core Datalake", "Enterprise Lake"); err != nil {
		t.Fatal(err)
	}
	prodMeta, _ := s.Meta("core-prod")
	devMeta, _ := s.Meta("core-dev")
	if prodMeta.Group != "Enterprise Lake/Prod" || devMeta.Group != "Enterprise Lake/Dev" {
		t.Fatalf("renamed workspace groups: prod=%q dev=%q", prodMeta.Group, devMeta.Group)
	}
	exp, _ = s.Explorer()
	if exp.GroupColors["Enterprise Lake/Prod"] != "#FF3621" {
		t.Fatalf("renamed group color lost: %v", exp.GroupColors)
	}
	if !reflect.DeepEqual(exp.CollapsedGroups, []string{"group:enterprise lake", "group:enterprise lake/prod"}) {
		t.Fatalf("renamed collapsed groups: %v", exp.CollapsedGroups)
	}

	// Set and clear group color.
	if err := s.SetGroupColor("Enterprise Lake/Prod", "#2272B4"); err != nil {
		t.Fatal(err)
	}
	exp, _ = s.Explorer()
	if exp.GroupColors["Enterprise Lake/Prod"] != "#2272B4" {
		t.Fatalf("SetGroupColor update failed: %v", exp.GroupColors)
	}
	if err := s.SetGroupColor("Enterprise Lake/Prod", ""); err != nil {
		t.Fatal(err)
	}
	exp, _ = s.Explorer()
	if _, ok := exp.GroupColors["Enterprise Lake/Prod"]; ok {
		t.Fatalf("SetGroupColor clear failed: %v", exp.GroupColors)
	}

	// Delete subgroup -> member workspace moves up to parent group, workspace itself is preserved.
	if err := s.DeleteGroup("Enterprise Lake/Prod"); err != nil {
		t.Fatal(err)
	}
	prodMeta, _ = s.Meta("core-prod")
	if prodMeta.Group != "Enterprise Lake" {
		t.Fatalf("after deleting subgroup, expected parent group, got %q", prodMeta.Group)
	}

	// Delete top-level group -> all descendants ungroup cleanly.
	if err := s.DeleteGroup("Enterprise Lake"); err != nil {
		t.Fatal(err)
	}
	prodMeta, _ = s.Meta("core-prod")
	devMeta, _ = s.Meta("core-dev")
	if prodMeta.Group != "" || devMeta.Group != "" {
		t.Fatalf("after deleting top-level group, expected ungrouped, got prod=%q dev=%q", prodMeta.Group, devMeta.Group)
	}
	exp, _ = s.Explorer()
	if !reflect.DeepEqual(exp.CustomGroups, []string{"Marketing Datalake"}) {
		t.Fatalf("remaining custom groups = %v", exp.CustomGroups)
	}
}
