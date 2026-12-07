// Package settings stores app-only metadata that does not belong in
// ~/.databrickscfg: per-workspace color, nickname, production flag and default
// volume, plus the last active workspace. It never holds credentials.
package settings

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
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
	GroupBy         string   `json:"groupBy,omitempty"`
	// SortBy is "name", "manual", "recent", "host", or "group".
	SortBy          string   `json:"sortBy,omitempty"`
	Density         string   `json:"density,omitempty"` // "comfortable" or "compact"
	ShowHost        bool     `json:"showHost"`
	ShowStatus      bool     `json:"showStatus"`
	ShowAuth        bool     `json:"showAuth"`
	BadgeAttributes []string `json:"badgeAttributes,omitempty"`
	CollapsedGroups []string `json:"collapsedGroups,omitempty"`
	CustomGroups    []string `json:"customGroups,omitempty"`
	OpenWorkspaces  []string `json:"openWorkspaces,omitempty"`
	SplitProfile    string   `json:"splitProfile,omitempty"`
	ShowHidden      bool     `json:"showHidden,omitempty"`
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

func (s *Store) read() (data, error) {
	d := data{
		Workspaces: map[string]WorkspaceMeta{},
		SQL:        map[string]SQLState{},
		Catalogs:   map[string]CatalogPrefs{},
		Notebooks:  map[string]NotebookState{},
		Volumes:    map[string]VolumePrefs{},
	}
	b, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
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
		return fmt.Errorf("write settings: %w", err)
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
