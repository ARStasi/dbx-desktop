// Package settings stores app-only metadata that does not belong in
// ~/.databrickscfg: per-workspace color, nickname, production flag and default
// volume, plus the last active workspace. It never holds credentials.
package settings

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

// ExecutionDefaults stores per-workspace execution defaults.
type ExecutionDefaults struct {
	DefaultWarehouseID string `json:"defaultWarehouseId,omitempty"`
	DefaultClusterID   string `json:"defaultClusterId,omitempty"`
	DefaultCatalog     string `json:"defaultCatalog,omitempty"`
	DefaultSchema      string `json:"defaultSchema,omitempty"`
	RowLimit           int    `json:"rowLimit,omitempty"`
	WorkspaceRootPath  string `json:"workspaceRootPath,omitempty"`
}

// SecurityPrefs stores per-workspace safety and guardrail preferences.
// When Customized is false, effective defaults derive from WorkspaceMeta.Prod.
type SecurityPrefs struct {
	// Level is "standard", "elevated", "strict", or "read-only".
	Level               string `json:"level,omitempty"`
	ReadOnly            bool   `json:"readOnly,omitempty"`
	ConfirmWrites       bool   `json:"confirmWrites,omitempty"`
	ConfirmDestructive  string `json:"confirmDestructive,omitempty"` // "", "confirm", "type-name"
	ConfirmComputeStart bool   `json:"confirmComputeStart,omitempty"`
	GenieMode           string `json:"genieMode,omitempty"` // "", "edit", "ask", "disabled"
	HighlightBanner     bool   `json:"highlightBanner,omitempty"`
	Customized          bool   `json:"customized,omitempty"`
}

// VisibilityPrefs controls which views and resources are shown for a workspace.
type VisibilityPrefs struct {
	// HiddenViews lists view IDs hidden by preference: "sql", "notebooks", "volumes", "insights".
	HiddenViews        []string `json:"hiddenViews,omitempty"`
	HideSystemCatalogs bool     `json:"hideSystemCatalogs,omitempty"`
	HiddenCatalogs     []string `json:"hiddenCatalogs,omitempty"`
}

// NavigationState remembers per-workspace navigation state in the app and explorer.
type NavigationState struct {
	LastView   string `json:"lastView,omitempty"`
	Expanded   bool   `json:"expanded,omitempty"`
	LastUsedAt int64  `json:"lastUsedAt,omitempty"`
}

// WorkspaceMeta is the app's own metadata for one profile.
type WorkspaceMeta struct {
	Nickname      string `json:"nickname"`
	Color         string `json:"color"`
	Prod          bool   `json:"prod"`
	DefaultVolume string `json:"defaultVolume"`

	Description   string            `json:"description,omitempty"`
	Group         string            `json:"group,omitempty"`
	Tags          []string          `json:"tags,omitempty"`
	Attributes    map[string]string `json:"attributes,omitempty"`
	Pinned        bool              `json:"pinned,omitempty"`
	Hidden        bool              `json:"hidden,omitempty"`
	SortOrder     int               `json:"sortOrder,omitempty"`
	ManualConnect bool              `json:"manualConnect,omitempty"`

	Execution  ExecutionDefaults `json:"execution,omitempty"`
	Security   SecurityPrefs     `json:"security,omitempty"`
	Visibility VisibilityPrefs   `json:"visibility,omitempty"`
	Navigation NavigationState   `json:"navigation,omitempty"`
}

// ExplorerPrefs stores how the multi-workspace explorer groups, sorts, and displays workspaces.
type ExplorerPrefs struct {
	// GroupBy is "none", "group", "auth", "security", "status", or "attr:<key>".
	GroupBy string `json:"groupBy,omitempty"`
	// SubGroupBy optionally nests a second grouping level: "", "none", "auth", "security", "status", or "attr:<key>".
	SubGroupBy string `json:"subGroupBy,omitempty"`
	// SortBy is "name", "manual", "recent", "host", or "group".
	SortBy          string            `json:"sortBy,omitempty"`
	Density         string            `json:"density,omitempty"` // "comfortable" or "compact"
	ShowHost        bool              `json:"showHost"`
	ShowStatus      bool              `json:"showStatus"`
	ShowAuth        bool              `json:"showAuth"`
	BadgeAttributes []string          `json:"badgeAttributes,omitempty"`
	CollapsedGroups []string          `json:"collapsedGroups,omitempty"`
	CustomGroups    []string          `json:"customGroups,omitempty"`
	GroupColors     map[string]string `json:"groupColors,omitempty"`
	OpenWorkspaces   []string          `json:"openWorkspaces,omitempty"`
	SplitProfile     string            `json:"splitProfile,omitempty"`
	ShowHidden       bool              `json:"showHidden,omitempty"`
	SidebarWidth     int               `json:"sidebarWidth,omitempty"`
	SidebarCollapsed bool              `json:"sidebarCollapsed,omitempty"`
	ShowSubtree      bool              `json:"showSubtree,omitempty"`
	ShowDetails      bool              `json:"showDetails,omitempty"`
	ShowTabs         bool              `json:"showTabs,omitempty"`
}

// SQLState is what the SQL scratchpad remembers for one profile.
type SQLState struct {
	WarehouseID string   `json:"warehouseId"`
	Tabs        []string `json:"tabs"`
	ActiveTab   string   `json:"activeTab"`
}

// NotebookState is what the notebook view remembers for one profile.
type NotebookState struct {
	// ClusterID is the chosen compute: a cluster ID, or "serverless".
	ClusterID string   `json:"clusterId"`
	Tabs      []string `json:"tabs"`
	ActiveTab string   `json:"activeTab"`
}

// CatalogPrefs is how the catalog browser is set up for one profile.
type CatalogPrefs struct {
	// Visible lists the catalogs to show. Empty means all of them.
	Visible []string `json:"visible,omitempty"`
	// Current is the catalog that was open last.
	Current string `json:"current,omitempty"`
	// Favorites are the catalogs and schemas pinned to the top of the browser.
	Favorites []CatalogFavorite `json:"favorites,omitempty"`
}

// CatalogFavorite is a pinned catalog, or a pinned schema when Schema is set.
type CatalogFavorite struct {
	Catalog string `json:"catalog"`
	Schema  string `json:"schema,omitempty"`
}

// VolumePrefs remembers the volumes browser's last path and pinned folders for
// one profile.
type VolumePrefs struct {
	LastPath  string   `json:"lastPath,omitempty"`
	Bookmarks []string `json:"bookmarks,omitempty"`
}

// SecretsPrefs remembers the non-secret Unity Catalog secrets navigation defaults
// for one profile (default catalog/schema and pinned schemas). It never stores
// secret values.
type SecretsPrefs struct {
	DefaultCatalog string            `json:"defaultCatalog,omitempty"`
	DefaultSchema  string            `json:"defaultSchema,omitempty"`
	PinnedSchemas  []CatalogFavorite `json:"pinnedSchemas,omitempty"`
}

// DesktopPrefs applies to the whole app, across workspaces.
type DesktopPrefs struct {
	KeepInTray    bool `json:"keepInTray"`
	Notifications bool `json:"notifications"`
}

// ProjectEntry is one registered local Databricks project. Personal profile
// bindings live here (never committed to Git) so teammates can share a repo
// with different ~/.databrickscfg profile names.
type ProjectEntry struct {
	ID            string            `json:"id"`
	Name          string            `json:"name"`
	Path          string            `json:"path"`
	ActiveStage   string            `json:"activeStage,omitempty"`
	StageProfiles map[string]string `json:"stageProfiles,omitempty"`
	LastOpenedAt  int64             `json:"lastOpenedAt,omitempty"`
}

// ProjectsPrefs stores registered local projects and the active selection.
type ProjectsPrefs struct {
	ActiveProjectID string         `json:"activeProjectId,omitempty"`
	Projects        []ProjectEntry `json:"projects,omitempty"`
}

type data struct {
	Active     string                   `json:"active"`
	Workspaces map[string]WorkspaceMeta `json:"workspaces"`
	// QueriesDir is the folder new query files are created in. Empty means
	// the default, Documents/dbx-desktop.
	QueriesDir string                   `json:"queriesDir,omitempty"`
	SQL        map[string]SQLState      `json:"sql,omitempty"`
	Catalogs   map[string]CatalogPrefs  `json:"catalogs,omitempty"`
	Notebooks  map[string]NotebookState `json:"notebooks,omitempty"`
	Volumes    map[string]VolumePrefs   `json:"volumes,omitempty"`
	Secrets    map[string]SecretsPrefs  `json:"secrets,omitempty"`
	CloudWatch map[string][]string      `json:"cloudWatch,omitempty"`
	Desktop    *DesktopPrefs            `json:"desktop,omitempty"`
	Explorer   *ExplorerPrefs           `json:"explorer,omitempty"`
	Projects   *ProjectsPrefs           `json:"projects,omitempty"`
}

func defaultExplorerPrefs() ExplorerPrefs {
	return ExplorerPrefs{
		GroupBy:    "group",
		SortBy:     "name",
		Density:    "comfortable",
		ShowHost:   true,
		ShowStatus: true,
		ShowAuth:   false,
	}
}

func (s *Store) Explorer() (ExplorerPrefs, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if d.Explorer == nil {
		return defaultExplorerPrefs(), err
	}
	p := *d.Explorer
	if p.GroupBy == "" {
		p.GroupBy = "group"
	}
	if p.SortBy == "" {
		p.SortBy = "name"
	}
	if p.Density == "" {
		p.Density = "comfortable"
	}
	return p, err
}

func (s *Store) SetExplorer(p ExplorerPrefs) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	d.Explorer = &p
	return s.write(d)
}

// NormalizeGroupPath cleans a slash-separated group path ("A / B / " -> "A/B").
func NormalizeGroupPath(raw string) string {
	parts := strings.Split(raw, "/")
	clean := make([]string, 0, len(parts))
	for _, part := range parts {
		p := strings.TrimSpace(part)
		if p != "" {
			clean = append(clean, p)
		}
	}
	return strings.Join(clean, "/")
}

// ParentGroupPath returns the parent path of a nested group, or "" for a top-level group.
func ParentGroupPath(path string) string {
	norm := NormalizeGroupPath(path)
	idx := strings.LastIndex(norm, "/")
	if idx < 0 {
		return ""
	}
	return norm[:idx]
}

// GroupPathMatches reports whether path is equal to target or a nested descendant of target (case-insensitive).
func GroupPathMatches(path, target string) bool {
	p := strings.ToLower(NormalizeGroupPath(path))
	t := strings.ToLower(NormalizeGroupPath(target))
	if p == "" || t == "" {
		return false
	}
	return p == t || strings.HasPrefix(p, t+"/")
}

func replaceGroupPrefix(path, oldPath, newPath string) (string, bool) {
	norm := NormalizeGroupPath(path)
	if norm == "" {
		return "", false
	}
	low := strings.ToLower(norm)
	oldLow := strings.ToLower(oldPath)
	if low == oldLow {
		return newPath, true
	}
	if strings.HasPrefix(low, oldLow+"/") {
		return newPath + norm[len(oldPath):], true
	}
	return norm, false
}

func ensureGroupHierarchy(groups []string, path string) []string {
	norm := NormalizeGroupPath(path)
	if norm == "" {
		return groups
	}
	seen := make(map[string]bool, len(groups))
	out := make([]string, 0, len(groups)+2)
	for _, g := range groups {
		ng := NormalizeGroupPath(g)
		if ng == "" {
			continue
		}
		k := strings.ToLower(ng)
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, ng)
	}
	segs := strings.Split(norm, "/")
	for i := 1; i <= len(segs); i++ {
		prefix := strings.Join(segs[:i], "/")
		k := strings.ToLower(prefix)
		if !seen[k] {
			seen[k] = true
			out = append(out, prefix)
		}
	}
	return out
}

func ensureExplorer(d *data) *ExplorerPrefs {
	if d.Explorer == nil {
		def := defaultExplorerPrefs()
		d.Explorer = &def
	}
	return d.Explorer
}

// CreateGroup registers a custom group (or nested subgroup path) and optional accent color.
func (s *Store) CreateGroup(path, color string) error {
	norm := NormalizeGroupPath(path)
	if norm == "" {
		return errors.New("group name cannot be empty")
	}
	color = strings.TrimSpace(color)

	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	exp := ensureExplorer(&d)
	exp.CustomGroups = ensureGroupHierarchy(exp.CustomGroups, norm)
	if exp.GroupBy == "" || exp.GroupBy == "none" {
		exp.GroupBy = "group"
	}
	if color != "" {
		if exp.GroupColors == nil {
			exp.GroupColors = map[string]string{}
		}
		setGroupColorMap(exp.GroupColors, norm, color)
	}
	return s.write(d)
}

func setGroupColorMap(colors map[string]string, path, color string) {
	low := strings.ToLower(path)
	for k := range colors {
		if strings.ToLower(NormalizeGroupPath(k)) == low {
			delete(colors, k)
		}
	}
	if color != "" {
		colors[path] = color
	}
}

// SetGroupColor sets or clears the accent color for a custom group path.
func (s *Store) SetGroupColor(path, color string) error {
	norm := NormalizeGroupPath(path)
	if norm == "" {
		return errors.New("group name cannot be empty")
	}
	color = strings.TrimSpace(color)

	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	exp := ensureExplorer(&d)
	if exp.GroupColors == nil && color != "" {
		exp.GroupColors = map[string]string{}
	}
	if exp.GroupColors != nil {
		setGroupColorMap(exp.GroupColors, norm, color)
		if len(exp.GroupColors) == 0 {
			exp.GroupColors = nil
		}
	}
	return s.write(d)
}

// RenameGroup renames a custom group path across workspaces, custom groups, colors, and collapsed state.
func (s *Store) RenameGroup(oldPath, newPath string) error {
	oldNorm := NormalizeGroupPath(oldPath)
	newNorm := NormalizeGroupPath(newPath)
	if oldNorm == "" || newNorm == "" {
		return errors.New("group name cannot be empty")
	}
	if strings.HasPrefix(strings.ToLower(newNorm), strings.ToLower(oldNorm)+"/") {
		return errors.New("cannot move a group inside itself")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}

	for profile, m := range d.Workspaces {
		if updated, ok := replaceGroupPrefix(m.Group, oldNorm, newNorm); ok {
			m.Group = updated
			d.Workspaces[profile] = m
		}
	}

	exp := ensureExplorer(&d)
	updatedGroups := make([]string, 0, len(exp.CustomGroups)+2)
	seen := map[string]bool{}
	addUnique := func(g string) {
		ng := NormalizeGroupPath(g)
		if ng == "" {
			return
		}
		k := strings.ToLower(ng)
		if !seen[k] {
			seen[k] = true
			updatedGroups = append(updatedGroups, ng)
		}
	}

	replacedAny := false
	for _, g := range exp.CustomGroups {
		if updated, ok := replaceGroupPrefix(g, oldNorm, newNorm); ok {
			replacedAny = true
			// Ensure parent ancestors of renamed path are registered.
			segs := strings.Split(updated, "/")
			for i := 1; i <= len(segs); i++ {
				addUnique(strings.Join(segs[:i], "/"))
			}
		} else {
			addUnique(g)
		}
	}
	if !replacedAny {
		segs := strings.Split(newNorm, "/")
		for i := 1; i <= len(segs); i++ {
			addUnique(strings.Join(segs[:i], "/"))
		}
	}
	exp.CustomGroups = updatedGroups

	if len(exp.GroupColors) > 0 {
		nextColors := make(map[string]string, len(exp.GroupColors))
		for k, v := range exp.GroupColors {
			if updated, ok := replaceGroupPrefix(k, oldNorm, newNorm); ok {
				setGroupColorMap(nextColors, updated, v)
			} else {
				setGroupColorMap(nextColors, NormalizeGroupPath(k), v)
			}
		}
		exp.GroupColors = nextColors
	}

	if len(exp.CollapsedGroups) > 0 {
		oldKey := "group:" + strings.ToLower(oldNorm)
		newKey := "group:" + strings.ToLower(newNorm)
		nextCollapsed := make([]string, 0, len(exp.CollapsedGroups))
		seenCollapsed := map[string]bool{}
		for _, id := range exp.CollapsedGroups {
			nextID := id
			if id == oldKey {
				nextID = newKey
			} else if strings.HasPrefix(id, oldKey+"/") {
				nextID = newKey + id[len(oldKey):]
			}
			if !seenCollapsed[nextID] {
				seenCollapsed[nextID] = true
				nextCollapsed = append(nextCollapsed, nextID)
			}
		}
		exp.CollapsedGroups = nextCollapsed
	}

	return s.write(d)
}

// DeleteGroup removes a group (and its nested subgroups) and moves member workspaces up to the parent group (or ungrouped).
func (s *Store) DeleteGroup(path string) error {
	norm := NormalizeGroupPath(path)
	if norm == "" {
		return errors.New("group name cannot be empty")
	}
	parent := ParentGroupPath(norm)

	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}

	for profile, m := range d.Workspaces {
		if GroupPathMatches(m.Group, norm) {
			m.Group = parent
			d.Workspaces[profile] = m
		}
	}

	exp := ensureExplorer(&d)
	if len(exp.CustomGroups) > 0 {
		kept := make([]string, 0, len(exp.CustomGroups))
		for _, g := range exp.CustomGroups {
			if !GroupPathMatches(g, norm) {
				kept = append(kept, g)
			}
		}
		exp.CustomGroups = kept
	}

	if len(exp.GroupColors) > 0 {
		for k := range exp.GroupColors {
			if GroupPathMatches(k, norm) {
				delete(exp.GroupColors, k)
			}
		}
		if len(exp.GroupColors) == 0 {
			exp.GroupColors = nil
		}
	}

	if len(exp.CollapsedGroups) > 0 {
		targetKey := "group:" + strings.ToLower(norm)
		kept := make([]string, 0, len(exp.CollapsedGroups))
		for _, id := range exp.CollapsedGroups {
			if id != targetKey && !strings.HasPrefix(id, targetKey+"/") {
				kept = append(kept, id)
			}
		}
		exp.CollapsedGroups = kept
	}

	return s.write(d)
}

// ReorderGroups persists an explicit ordering for custom groups while preserving any unlisted groups.
func (s *Store) ReorderGroups(paths []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	exp := ensureExplorer(&d)
	seen := map[string]bool{}
	ordered := make([]string, 0, len(paths)+len(exp.CustomGroups))
	add := func(raw string) {
		ng := NormalizeGroupPath(raw)
		if ng == "" {
			return
		}
		k := strings.ToLower(ng)
		if !seen[k] {
			seen[k] = true
			ordered = append(ordered, ng)
		}
	}
	for _, p := range paths {
		add(p)
	}
	for _, g := range exp.CustomGroups {
		add(g)
	}
	exp.CustomGroups = ordered
	return s.write(d)
}

// AssignGroup assigns a normalized group path (or "" to ungroup) to one or more workspaces
// and registers the group hierarchy in ExplorerPrefs.CustomGroups.
func (s *Store) AssignGroup(profiles []string, group string) error {
	norm := NormalizeGroupPath(group)
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	for _, profile := range profiles {
		m := d.Workspaces[profile]
		m.Group = norm
		d.Workspaces[profile] = m
	}
	if norm != "" {
		exp := ensureExplorer(&d)
		exp.CustomGroups = ensureGroupHierarchy(exp.CustomGroups, norm)
	}
	return s.write(d)
}

func (s *Store) Desktop() (DesktopPrefs, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if d.Desktop == nil {
		return DesktopPrefs{KeepInTray: true}, err
	}
	return *d.Desktop, err
}

func (s *Store) SetDesktop(p DesktopPrefs) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	d.Desktop = &p
	return s.write(d)
}

// CloudWatch returns provider IDs mapped to watched region IDs. This is an
// app-wide preference and does not depend on the active workspace.
func (s *Store) CloudWatch() (map[string][]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if d.CloudWatch == nil {
		d.CloudWatch = map[string][]string{}
	}
	return d.CloudWatch, err
}

func (s *Store) SetCloudWatch(watch map[string][]string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	d.CloudWatch = watch
	return s.write(d)
}

// Store is a JSON file in the per-user config folder.
type Store struct {
	path string
	mu   sync.Mutex

	cacheValid    bool
	cacheNotExist bool
	cacheInfo     os.FileInfo
	cached        data
}

// DefaultPath returns <user config dir>/dbx-desktop/settings.json, or the
// folder named by DBX_DESKTOP_CONFIG_DIR when set.
func DefaultPath() (string, error) {
	dir := os.Getenv("DBX_DESKTOP_CONFIG_DIR")
	if dir == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			return "", fmt.Errorf("find config folder: %w", err)
		}
		dir = filepath.Join(base, "dbx-desktop")
	}
	return filepath.Join(dir, "settings.json"), nil
}

// New returns a store backed by the file at path.
func New(path string) *Store { return &Store{path: path} }

// Dir returns the folder that holds settings.json.
func (s *Store) Dir() string { return filepath.Dir(s.path) }

// QueriesDir returns the configured root folder for scratchpads, or "" when the default applies.
func (s *Store) QueriesDir() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	return d.QueriesDir, err
}

// SetQueriesDir stores a custom scratchpad root folder, or clears it when dir is empty.
func (s *Store) SetQueriesDir(dir string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	d.QueriesDir = dir
	return s.write(d)
}

func cloneWorkspaceMeta(m WorkspaceMeta) WorkspaceMeta {
	m.Tags = slices.Clone(m.Tags)
	m.Attributes = maps.Clone(m.Attributes)
	m.Visibility.HiddenViews = slices.Clone(m.Visibility.HiddenViews)
	m.Visibility.HiddenCatalogs = slices.Clone(m.Visibility.HiddenCatalogs)
	return m
}

func cloneData(src data) data {
	out := data{
		Active:     src.Active,
		QueriesDir: src.QueriesDir,
		Workspaces: make(map[string]WorkspaceMeta, len(src.Workspaces)),
		SQL:        make(map[string]SQLState, len(src.SQL)),
		Catalogs:   make(map[string]CatalogPrefs, len(src.Catalogs)),
		Notebooks:  make(map[string]NotebookState, len(src.Notebooks)),
		Volumes:    make(map[string]VolumePrefs, len(src.Volumes)),
		Secrets:    make(map[string]SecretsPrefs, len(src.Secrets)),
	}
	for k, v := range src.Workspaces {
		out.Workspaces[k] = cloneWorkspaceMeta(v)
	}
	for k, v := range src.SQL {
		v.Tabs = slices.Clone(v.Tabs)
		out.SQL[k] = v
	}
	for k, v := range src.Catalogs {
		v.Visible = slices.Clone(v.Visible)
		v.Favorites = slices.Clone(v.Favorites)
		out.Catalogs[k] = v
	}
	for k, v := range src.Notebooks {
		v.Tabs = slices.Clone(v.Tabs)
		out.Notebooks[k] = v
	}
	for k, v := range src.Volumes {
		v.Bookmarks = slices.Clone(v.Bookmarks)
		out.Volumes[k] = v
	}
	for k, v := range src.Secrets {
		v.PinnedSchemas = slices.Clone(v.PinnedSchemas)
		out.Secrets[k] = v
	}
	if src.CloudWatch != nil {
		out.CloudWatch = make(map[string][]string, len(src.CloudWatch))
		for k, v := range src.CloudWatch {
			out.CloudWatch[k] = slices.Clone(v)
		}
	}
	if src.Desktop != nil {
		cp := *src.Desktop
		out.Desktop = &cp
	}
	if src.Explorer != nil {
		cp := *src.Explorer
		cp.BadgeAttributes = slices.Clone(cp.BadgeAttributes)
		cp.CollapsedGroups = slices.Clone(cp.CollapsedGroups)
		cp.CustomGroups = slices.Clone(cp.CustomGroups)
		cp.OpenWorkspaces = slices.Clone(cp.OpenWorkspaces)
		out.Explorer = &cp
	}
	if src.Projects != nil {
		cp := *src.Projects
		if src.Projects.Projects != nil {
			cp.Projects = make([]ProjectEntry, len(src.Projects.Projects))
			for i, p := range src.Projects.Projects {
				p.StageProfiles = maps.Clone(p.StageProfiles)
				cp.Projects[i] = p
			}
		}
		out.Projects = &cp
	}
	return out
}

func sameFileStat(a, b os.FileInfo) bool {
	return a != nil && b != nil && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime()) && os.SameFile(a, b)
}

func (s *Store) read() (data, error) {
	info, statErr := os.Stat(s.path)
	if statErr == nil && s.cacheValid && !s.cacheNotExist && sameFileStat(info, s.cacheInfo) {
		return cloneData(s.cached), nil
	}
	if errors.Is(statErr, os.ErrNotExist) && s.cacheValid && s.cacheNotExist {
		return cloneData(s.cached), nil
	}

	d := data{
		Workspaces: map[string]WorkspaceMeta{},
		SQL:        map[string]SQLState{},
		Catalogs:   map[string]CatalogPrefs{},
		Notebooks:  map[string]NotebookState{},
		Volumes:    map[string]VolumePrefs{},
		Secrets:    map[string]SecretsPrefs{},
	}
	if errors.Is(statErr, os.ErrNotExist) {
		s.cached = cloneData(d)
		s.cacheValid = true
		s.cacheNotExist = true
		s.cacheInfo = nil
		return d, nil
	}
	b, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		s.cached = cloneData(d)
		s.cacheValid = true
		s.cacheNotExist = true
		s.cacheInfo = nil
		return d, nil
	}
	if err != nil {
		return d, fmt.Errorf("read settings: %w", err)
	}
	if err := json.Unmarshal(b, &d); err != nil {
		return d, fmt.Errorf("settings file %s is not valid JSON: %w", s.path, err)
	}
	if d.Workspaces == nil {
		d.Workspaces = map[string]WorkspaceMeta{}
	}
	if d.SQL == nil {
		d.SQL = map[string]SQLState{}
	}
	if d.Catalogs == nil {
		d.Catalogs = map[string]CatalogPrefs{}
	}
	if d.Notebooks == nil {
		d.Notebooks = map[string]NotebookState{}
	}
	if d.Volumes == nil {
		d.Volumes = map[string]VolumePrefs{}
	}
	if d.Secrets == nil {
		d.Secrets = map[string]SecretsPrefs{}
	}
	if statErr == nil {
		s.cached = cloneData(d)
		s.cacheValid = true
		s.cacheNotExist = false
		s.cacheInfo = info
	}
	return d, nil
}

func (s *Store) write(d data) error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return fmt.Errorf("write settings: %w", err)
	}
	b, err := json.MarshalIndent(d, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return fmt.Errorf("write settings: %w", err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		s.cacheValid = false
		return fmt.Errorf("write settings: %w", err)
	}
	if info, err := os.Stat(s.path); err == nil {
		s.cached = cloneData(d)
		s.cacheValid = true
		s.cacheNotExist = false
		s.cacheInfo = info
	} else {
		s.cacheValid = false
	}
	return nil
}

// Snapshot returns the active profile name and all workspace metadata.
func (s *Store) Snapshot() (string, map[string]WorkspaceMeta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	return d.Active, d.Workspaces, err
}

// SetMeta saves the metadata for one profile.
func (s *Store) SetMeta(profile string, m WorkspaceMeta) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	d.Workspaces[profile] = m
	return s.write(d)
}

// Meta returns the saved metadata for one profile.
func (s *Store) Meta(profile string) (WorkspaceMeta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	return d.Workspaces[profile], err
}

// PatchNavigation updates only the navigation state of a profile without overwriting other metadata.
func (s *Store) PatchNavigation(profile string, nav NavigationState) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	m := d.Workspaces[profile]
	if nav.LastView != "" {
		m.Navigation.LastView = nav.LastView
	}
	m.Navigation.Expanded = nav.Expanded
	if nav.LastUsedAt > 0 {
		m.Navigation.LastUsedAt = nav.LastUsedAt
	}
	d.Workspaces[profile] = m
	return s.write(d)
}

// UpdateAllMeta lets callers atomically update metadata across multiple profiles (e.g. reorder or bulk group assignment).
func (s *Store) UpdateAllMeta(fn func(map[string]WorkspaceMeta)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	fn(d.Workspaces)
	return s.write(d)
}

// SetActive records the last active profile.
func (s *Store) SetActive(profile string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	d.Active = profile
	return s.write(d)
}

// Forget drops the metadata for a removed profile.
func (s *Store) Forget(profile string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	delete(d.Workspaces, profile)
	delete(d.SQL, profile)
	delete(d.Catalogs, profile)
	delete(d.Notebooks, profile)
	delete(d.Volumes, profile)
	delete(d.Secrets, profile)
	if d.Active == profile {
		d.Active = ""
	}
	if d.Explorer != nil {
		filtered := make([]string, 0, len(d.Explorer.OpenWorkspaces))
		for _, p := range d.Explorer.OpenWorkspaces {
			if p != profile {
				filtered = append(filtered, p)
			}
		}
		d.Explorer.OpenWorkspaces = filtered
		if d.Explorer.SplitProfile == profile {
			d.Explorer.SplitProfile = ""
		}
	}
	if d.Projects != nil {
		for i := range d.Projects.Projects {
			for st, prof := range d.Projects.Projects[i].StageProfiles {
				if prof == profile {
					delete(d.Projects.Projects[i].StageProfiles, st)
				}
			}
		}
	}
	return s.write(d)
}

// Projects returns the registered local projects and active project ID.
func (s *Store) Projects() (ProjectsPrefs, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if d.Projects == nil {
		return ProjectsPrefs{Projects: []ProjectEntry{}}, err
	}
	p := *d.Projects
	if p.Projects == nil {
		p.Projects = []ProjectEntry{}
	}
	return p, err
}

// SetProjects saves the registered local projects and active project ID.
func (s *Store) SetProjects(p ProjectsPrefs) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	d.Projects = &p
	return s.write(d)
}

// SQL returns the scratchpad state for a profile and the queries folder
// override, which is empty when the default applies.
func (s *Store) SQL(profile string) (SQLState, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	return d.SQL[profile], d.QueriesDir, err
}

// SetSQL saves the scratchpad state for a profile.
func (s *Store) SetSQL(profile string, st SQLState) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	d.SQL[profile] = st
	return s.write(d)
}

// Catalogs returns the catalog browser preferences for a profile.
func (s *Store) Catalogs(profile string) (CatalogPrefs, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	return d.Catalogs[profile], err
}

// SetCatalogs saves the catalog browser preferences for a profile.
func (s *Store) SetCatalogs(profile string, p CatalogPrefs) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	if len(p.Visible) == 0 && p.Current == "" && len(p.Favorites) == 0 {
		delete(d.Catalogs, profile)
	} else {
		d.Catalogs[profile] = p
	}
	return s.write(d)
}

// Notebooks returns the notebook view state for a profile and the queries
// folder override, which is empty when the default applies.
func (s *Store) Notebooks(profile string) (NotebookState, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	return d.Notebooks[profile], d.QueriesDir, err
}

// SetNotebooks saves the notebook view state for a profile.
func (s *Store) SetNotebooks(profile string, st NotebookState) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	d.Notebooks[profile] = st
	return s.write(d)
}

// Volumes returns the saved volume browser preferences for a profile.
func (s *Store) Volumes(profile string) (VolumePrefs, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	return d.Volumes[profile], err
}

// SetVolumes saves the volume browser preferences for a profile.
func (s *Store) SetVolumes(profile string, p VolumePrefs) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	if p.LastPath == "" && len(p.Bookmarks) == 0 {
		delete(d.Volumes, profile)
	} else {
		d.Volumes[profile] = p
	}
	return s.write(d)
}

// Secrets returns the saved Unity Catalog secrets navigation defaults for a profile.
func (s *Store) Secrets(profile string) (SecretsPrefs, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	return d.Secrets[profile], err
}

// SetSecrets saves the non-secret Unity Catalog secrets navigation defaults for a profile.
func (s *Store) SetSecrets(profile string, p SecretsPrefs) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.read()
	if err != nil {
		return err
	}
	if p.DefaultCatalog == "" && p.DefaultSchema == "" && len(p.PinnedSchemas) == 0 {
		delete(d.Secrets, profile)
	} else {
		d.Secrets[profile] = p
	}
	return s.write(d)
}
