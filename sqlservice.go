package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/databricks/databricks-sdk-go/service/catalog"
	"github.com/databricks/databricks-sdk-go/service/sql"
	"github.com/wailsapp/wails/v3/pkg/application"

	"dbx-desktop/internal/queries"
	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/sqlexec"
	"dbx-desktop/internal/wsfiles"
)

const browseTimeout = 30 * time.Second

// QueryTab is an open query file with its content.
type QueryTab struct {
	File    queries.File `json:"file"`
	Content string       `json:"content"`
	Hash    string       `json:"hash,omitempty"`
	Tags    []string     `json:"tags,omitempty"`
	// Remote is set when the file is the local copy of a workspace file.
	Remote *RemoteFile `json:"remote,omitempty"`
}

// FileSyncStatus reports whether a local file changed on disk outside the app.
type FileSyncStatus struct {
	Changed  bool   `json:"changed"`
	Missing  bool   `json:"missing"`
	Content  string `json:"content,omitempty"`
	Modified int64  `json:"modified,omitempty"`
	Hash     string `json:"hash,omitempty"`
}

// SQLWorkspaceState is what the scratchpad restores when it opens.
type SQLWorkspaceState struct {
	// Dir is the folder new query files are created in for this workspace.
	Dir         string     `json:"dir"`
	WarehouseID string     `json:"warehouseId"`
	Tabs        []QueryTab `json:"tabs"`
	ActiveTab   string     `json:"activeTab"`
	// Trash is true when deleted query files go to the system trash.
	Trash bool `json:"trash"`
}

// DeleteResult reports which query files were deleted and why others were not.
type DeleteResult struct {
	Deleted []string `json:"deleted"`
	// Errors holds one message per file that could not be deleted.
	Errors []string `json:"errors"`
}

// TableRef is a table or view in a schema.
type TableRef struct {
	Name     string `json:"name"`
	FullName string `json:"fullName"`
	Type     string `json:"type"`
}

// SQLService backs the SQL scratchpad: query files, running statements, the
// catalog tree, warehouse controls and history.
type SQLService struct {
	pool       *clientPool
	store      *settings.Store
	meta       *queries.MetaStore
	historyDir string
	// mirrorDir holds local copies of workspace files, one folder per profile.
	mirrorDir string

	mu          sync.Mutex
	running     map[string]context.CancelFunc
	mirrors     map[string]*wsfiles.Mirror
	recentBooks []bookReference
}

// NewSQLService shares the workspace service's clients and settings.
func NewSQLService(ws *WorkspaceService) (*SQLService, error) {
	settingsPath, err := settings.DefaultPath()
	if err != nil {
		return nil, err
	}
	baseDir := filepath.Dir(settingsPath)
	return &SQLService{
		pool:       ws.pool,
		store:      ws.store,
		meta:       queries.NewMetaStore(filepath.Join(baseDir, "scratchmeta")),
		historyDir: filepath.Join(baseDir, "history"),
		mirrorDir:  filepath.Join(baseDir, "workspace"),
		running:    map[string]context.CancelFunc{},
		mirrors:    map[string]*wsfiles.Mirror{},
	}, nil
}

func (s *SQLService) dir(profile string) (string, error) {
	_, root, err := s.store.SQL(profile)
	if err != nil {
		return "", err
	}
	if root == "" {
		if root, err = queries.DefaultRoot(); err != nil {
			return "", err
		}
	}
	return queries.Dir(root, profile), nil
}

// State returns the saved scratchpad state for a workspace. Tabs whose files
// no longer exist are dropped.
func (s *SQLService) State(profile string) (SQLWorkspaceState, error) {
	out := SQLWorkspaceState{Tabs: []QueryTab{}}
	st, _, err := s.store.SQL(profile)
	if err != nil {
		return out, err
	}
	if out.Dir, err = s.dir(profile); err != nil {
		return out, err
	}
	out.WarehouseID = st.WarehouseID
	if out.WarehouseID == "" {
		if meta, err := s.store.Meta(profile); err == nil && meta.Execution.DefaultWarehouseID != "" {
			out.WarehouseID = meta.Execution.DefaultWarehouseID
		}
	}
	out.Trash = queries.HasTrash()
	for _, path := range st.Tabs {
		tab, err := s.OpenQueryFile(path)
		if err != nil {
			continue
		}
		tab.Remote = s.remoteInfo(profile, path, tab.Content)
		if s.meta != nil {
			tab.Tags = s.meta.GetTags(profile, path)
			tab.File.Tags = tab.Tags
		}
		out.Tabs = append(out.Tabs, tab)
		if path == st.ActiveTab {
			out.ActiveTab = path
		}
	}
	return out, nil
}

// SaveState remembers the chosen warehouse and which tabs are open.
func (s *SQLService) SaveState(profile, warehouseID string, tabs []string, activeTab string) error {
	if tabs == nil {
		tabs = []string{}
	}
	return s.store.SetSQL(profile, settings.SQLState{WarehouseID: warehouseID, Tabs: tabs, ActiveTab: activeTab})
}

// NewQueryFile creates an empty Untitled-N.sql in the workspace's folder.
func (s *SQLService) NewQueryFile(profile string) (QueryTab, error) {
	dir, err := s.dir(profile)
	if err != nil {
		return QueryTab{}, err
	}
	f, err := queries.NewUntitled(dir)
	f.Kind = "sql"
	return QueryTab{File: f, Hash: queries.ContentHash("")}, err
}

// ListQueryFiles lists the .sql files in the workspace's folder, newest first,
// with stored tags attached.
func (s *SQLService) ListQueryFiles(profile string) ([]queries.File, error) {
	dir, err := s.dir(profile)
	if err != nil {
		return nil, err
	}
	files, err := queries.List(dir)
	if err != nil {
		return nil, err
	}
	for i := range files {
		files[i].Kind = "sql"
	}
	return s.meta.Apply(profile, files), nil
}

// SearchQueryFiles searches scratch SQL files by filename, tags, and content.
func (s *SQLService) SearchQueryFiles(profile, query string, tags []string) ([]queries.File, error) {
	files, err := s.ListQueryFiles(profile)
	if err != nil {
		return nil, err
	}
	return queries.Search(files, query, tags), nil
}

// AllQueryTags returns every unique tag used across the workspace's SQL scratchpads.
func (s *SQLService) AllQueryTags(profile string) ([]string, error) {
	files, err := s.ListQueryFiles(profile)
	if err != nil {
		return nil, err
	}
	return s.meta.AllTags(profile, files), nil
}

// SetQueryTags updates the tags attached to a SQL scratchpad file.
func (s *SQLService) SetQueryTags(profile, path string, tags []string) ([]string, error) {
	return s.meta.SetTags(profile, path, tags)
}

// OpenQueryFile reads a .sql file from anywhere on disk.
func (s *SQLService) OpenQueryFile(path string) (QueryTab, error) {
	content, err := queries.Read(path)
	if err != nil {
		return QueryTab{}, cleanFileErr(err)
	}
	st, err := os.Stat(path)
	if err != nil {
		return QueryTab{}, cleanFileErr(err)
	}
	return QueryTab{
		File:    queries.File{Path: path, Name: filepath.Base(path), Modified: st.ModTime().UnixMilli(), Kind: "sql"},
		Content: content,
		Hash:    queries.ContentHash(content),
	}, nil
}

// OpenQueryFileWithMeta reads a .sql file and attaches workspace link and tags.
func (s *SQLService) OpenQueryFileWithMeta(profile, path string) (QueryTab, error) {
	tab, err := s.OpenQueryFile(path)
	if err != nil {
		return QueryTab{}, err
	}
	tab.Remote = s.remoteInfo(profile, path, tab.Content)
	if s.meta != nil {
		tab.Tags = s.meta.GetTags(profile, path)
		tab.File.Tags = tab.Tags
	}
	return tab, nil
}

// WriteQueryFile saves a query's text to its file.
func (s *SQLService) WriteQueryFile(path, content string) error {
	return cleanFileErr(queries.Write(path, content))
}

// CheckFileChanged checks whether a local .sql file changed on disk since the
// app last read or wrote knownHash.
func (s *SQLService) CheckFileChanged(path, knownHash string) (FileSyncStatus, error) {
	content, err := queries.Read(path)
	if errors.Is(err, os.ErrNotExist) {
		return FileSyncStatus{Missing: true}, nil
	}
	if err != nil {
		return FileSyncStatus{}, cleanFileErr(err)
	}
	st, err := os.Stat(path)
	if err != nil {
		return FileSyncStatus{}, cleanFileErr(err)
	}
	h := queries.ContentHash(content)
	if h == knownHash {
		return FileSyncStatus{Changed: false, Modified: st.ModTime().UnixMilli(), Hash: h}, nil
	}
	return FileSyncStatus{Changed: true, Content: content, Modified: st.ModTime().UnixMilli(), Hash: h}, nil
}

// RenameQueryFile renames a query file within its folder and moves its tags.
func (s *SQLService) RenameQueryFile(profile, path, newName string) (queries.File, error) {
	f, err := queries.Rename(path, newName)
	if err != nil {
		return f, cleanFileErr(err)
	}
	f.Kind = "sql"
	if s.meta != nil && profile != "" {
		_ = s.meta.Rename(profile, path, f.Path)
		f.Tags = s.meta.GetTags(profile, f.Path)
	}
	return f, nil
}

// DeleteQueryFiles moves query files in the workspace's scratch folder to the
// trash, or removes them where there is none. Files outside that folder are
// refused.
func (s *SQLService) DeleteQueryFiles(profile string, paths []string) (DeleteResult, error) {
	out := DeleteResult{Deleted: []string{}, Errors: []string{}}
	dir, err := s.dir(profile)
	if err != nil {
		return out, err
	}
	for _, p := range paths {
		if err := queries.Delete(dir, p); err != nil {
			out.Errors = append(out.Errors, cleanFileErr(err).Error())
			continue
		}
		out.Deleted = append(out.Deleted, p)
	}
	if s.meta != nil && len(out.Deleted) > 0 {
		_ = s.meta.Delete(profile, out.Deleted...)
	}
	return out, nil
}

// PruneEmptyUntitled removes an untouched empty Untitled-N.sql file in the
// workspace's scratch folder so closing empty drafts leaves no clutter behind.
func (s *SQLService) PruneEmptyUntitled(profile, path string) (bool, error) {
	dir, err := s.dir(profile)
	if err != nil {
		return false, err
	}
	if !queries.IsEmptyUntitled(dir, path, queries.SQL) {
		return false, nil
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, cleanFileErr(err)
	}
	if s.meta != nil {
		_ = s.meta.Delete(profile, path)
	}
	return true, nil
}

// ConvertToLocalFile prompts for a destination path and saves the scratchpad as
// a permanent local .sql project file. When keepCopy is false and the source
// lives in the scratch folder, the scratch copy is removed.
func (s *SQLService) ConvertToLocalFile(profile, localPath string, keepCopy bool) (QueryTab, error) {
	app := application.Get()
	if app == nil {
		return QueryTab{}, errors.New("the file dialog is not available")
	}
	suggested := filepath.Base(localPath)
	dest, err := app.Dialog.SaveFile().
		SetFilename(suggested).
		AddFilter("SQL files", "*.sql").
		PromptForSingleSelection()
	if err != nil || dest == "" {
		return QueryTab{}, err
	}
	if !strings.EqualFold(filepath.Ext(dest), queries.SQL) {
		dest += queries.SQL
	}
	return s.SaveToLocalPath(profile, localPath, dest, keepCopy)
}

// SaveToLocalPath copies or moves a local SQL scratchpad to destPath.
func (s *SQLService) SaveToLocalPath(profile, localPath, destPath string, keepCopy bool) (QueryTab, error) {
	content, err := queries.Read(localPath)
	if err != nil {
		return QueryTab{}, cleanFileErr(err)
	}
	if err := queries.Write(destPath, content); err != nil {
		return QueryTab{}, cleanFileErr(err)
	}
	same := filepath.Clean(localPath) == filepath.Clean(destPath)
	if !same && !keepCopy {
		if scratch, err := s.dir(profile); err == nil && wsfiles.Within(scratch, localPath) {
			_ = os.Remove(localPath)
			if s.meta != nil {
				_ = s.meta.Rename(profile, localPath, destPath)
			}
		}
	} else if !same && s.meta != nil {
		if tags := s.meta.GetTags(profile, localPath); len(tags) > 0 {
			_, _ = s.meta.SetTags(profile, destPath, tags)
		}
	}
	return s.OpenQueryFileWithMeta(profile, destPath)
}

// PickQueryFile shows the native open dialog for a .sql file. It returns an
// empty path when the user cancels.
func (s *SQLService) PickQueryFile() (string, error) {
	app := application.Get()
	if app == nil {
		return "", errors.New("the file dialog is not available")
	}
	return app.Dialog.OpenFile().
		SetTitle("Open SQL file").
		AddFilter("SQL files", "*.sql").
		CanChooseFiles(true).
		PromptForSingleSelection()
}

// SaveTextFile shows the native save dialog and writes content to the chosen
// file. It returns an empty path when the user cancels.
func (s *SQLService) SaveTextFile(suggestedName, content string) (string, error) {
	app := application.Get()
	if app == nil {
		return "", errors.New("the file dialog is not available")
	}
	path, err := app.Dialog.SaveFile().
		SetFilename(suggestedName).
		AddFilter("CSV files", "*.csv").
		PromptForSingleSelection()
	if err != nil || path == "" {
		return "", err
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		return "", cleanFileErr(err)
	}
	return path, nil
}

// ListWarehouses returns the workspace's SQL warehouses, running ones first.
func (s *SQLService) ListWarehouses(profile string) ([]Warehouse, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	ctx, cancel := context.WithTimeout(context.Background(), browseTimeout)
	defer cancel()
	list, err := warehouses(ctx, c)
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	return list, nil
}

// StartWarehouse asks a warehouse to start. It returns once the request is
// accepted, not when the warehouse is running.
func (s *SQLService) StartWarehouse(profile, id string) error {
	c, err := s.pool.get(profile)
	if err != nil {
		return errors.New(cleanErr(err))
	}
	ctx, cancel := context.WithTimeout(context.Background(), browseTimeout)
	defer cancel()
	if _, err := c.warehouses.Start(ctx, sql.StartRequest{Id: id}); err != nil {
		return errors.New(cleanErr(err))
	}
	return nil
}

// StopWarehouse asks a warehouse to stop. Queries running on it are ended.
func (s *SQLService) StopWarehouse(profile, id string) error {
	c, err := s.pool.get(profile)
	if err != nil {
		return errors.New(cleanErr(err))
	}
	ctx, cancel := context.WithTimeout(context.Background(), browseTimeout)
	defer cancel()
	if _, err := c.warehouses.Stop(ctx, sql.StopRequest{Id: id}); err != nil {
		return errors.New(cleanErr(err))
	}
	return nil
}

// ListCatalogs returns catalog names, sorted.
func (s *SQLService) ListCatalogs(profile string) ([]string, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	ctx, cancel := context.WithTimeout(context.Background(), browseTimeout)
	defer cancel()
	list, err := c.catalogs.ListAll(ctx, catalog.ListCatalogsRequest{})
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	names := make([]string, 0, len(list))
	for _, x := range list {
		names = append(names, x.Name)
	}
	sortFold(names)
	return names, nil
}

// CatalogPrefs returns which catalogs the browser shows for a workspace and
// which one was open last. An empty Visible list means all catalogs.
func (s *SQLService) CatalogPrefs(profile string) (settings.CatalogPrefs, error) {
	p, err := s.store.Catalogs(profile)
	if p.Visible == nil {
		p.Visible = []string{}
	}
	if p.Favorites == nil {
		p.Favorites = []settings.CatalogFavorite{}
	}
	return p, err
}

// SaveCatalogPrefs remembers which catalogs to show and which one is open.
func (s *SQLService) SaveCatalogPrefs(profile string, p settings.CatalogPrefs) error {
	seen := map[string]bool{}
	visible := make([]string, 0, len(p.Visible))
	for _, name := range p.Visible {
		name = strings.TrimSpace(name)
		if name != "" && !seen[name] {
			seen[name] = true
			visible = append(visible, name)
		}
	}
	sortFold(visible)
	p.Visible = visible
	p.Current = strings.TrimSpace(p.Current)
	p.Favorites = cleanFavorites(p.Favorites)
	return s.store.SetCatalogs(profile, p)
}

// cleanFavorites trims names, drops blanks and repeats, and sorts catalogs
// before their schemas so the browser lists them in a stable order.
func cleanFavorites(in []settings.CatalogFavorite) []settings.CatalogFavorite {
	seen := map[settings.CatalogFavorite]bool{}
	out := make([]settings.CatalogFavorite, 0, len(in))
	for _, f := range in {
		f.Catalog = strings.TrimSpace(f.Catalog)
		f.Schema = strings.TrimSpace(f.Schema)
		if f.Catalog == "" || seen[f] {
			continue
		}
		seen[f] = true
		out = append(out, f)
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if ca, cb := strings.ToLower(a.Catalog), strings.ToLower(b.Catalog); ca != cb {
			return ca < cb
		}
		return strings.ToLower(a.Schema) < strings.ToLower(b.Schema)
	})
	return out
}

// ListSchemas returns the schema names in a catalog, sorted.
func (s *SQLService) ListSchemas(profile, catalogName string) ([]string, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	ctx, cancel := context.WithTimeout(context.Background(), browseTimeout)
	defer cancel()
	list, err := c.schemas.ListAll(ctx, catalog.ListSchemasRequest{CatalogName: catalogName})
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	names := make([]string, 0, len(list))
	for _, x := range list {
		names = append(names, x.Name)
	}
	sortFold(names)
	return names, nil
}

// ListTables returns the tables and views in a schema, sorted by name.
func (s *SQLService) ListTables(profile, catalogName, schemaName string) ([]TableRef, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	ctx, cancel := context.WithTimeout(context.Background(), browseTimeout)
	defer cancel()
	list, err := c.tables.ListAll(ctx, catalog.ListTablesRequest{
		CatalogName:    catalogName,
		SchemaName:     schemaName,
		OmitColumns:    true,
		OmitProperties: true,
	})
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	out := make([]TableRef, 0, len(list))
	for _, t := range list {
		out = append(out, TableRef{Name: t.Name, FullName: t.FullName, Type: string(t.TableType)})
	}
	sort.SliceStable(out, func(i, j int) bool {
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// TableColumns returns a table's columns in their defined order.
func (s *SQLService) TableColumns(profile, fullName string) ([]sqlexec.Column, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	ctx, cancel := context.WithTimeout(context.Background(), browseTimeout)
	defer cancel()
	t, err := c.tables.Get(ctx, catalog.GetTableRequest{FullName: fullName})
	if err != nil {
		return nil, errors.New(cleanErr(err))
	}
	cols := append([]catalog.ColumnInfo(nil), t.Columns...)
	sort.SliceStable(cols, func(i, j int) bool { return cols[i].Position < cols[j].Position })
	out := make([]sqlexec.Column, 0, len(cols))
	for _, col := range cols {
		out = append(out, sqlexec.Column{Name: col.Name, Type: col.TypeText})
	}
	return out, nil
}

// RunQuery runs one statement on a warehouse and waits for the result. runID
// is chosen by the caller so it can cancel the run with CancelQuery.
func (s *SQLService) RunQuery(profile, warehouseID, statement, runID string) sqlexec.Result {
	return s.RunQueryInFile(profile, warehouseID, "", "", "", statement, runID)
}

// RunQueryInFile runs one statement on a warehouse and records the source file
// and warehouse name in execution history.
func (s *SQLService) RunQueryInFile(profile, warehouseID, warehouseName, filePath, fileName, statement, runID string) sqlexec.Result {
	statement = strings.TrimSpace(statement)
	if statement == "" {
		return emptyResult("There is no statement to run.")
	}
	if warehouseID == "" {
		return emptyResult("Choose a SQL warehouse first.")
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return emptyResult(cleanErr(err))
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

	var execOpts sqlexec.Options
	if meta, err := s.store.Meta(profile); err == nil {
		execOpts = sqlexec.Options{
			Catalog:  meta.Execution.DefaultCatalog,
			Schema:   meta.Execution.DefaultSchema,
			RowLimit: meta.Execution.RowLimit,
		}
	}
	res := sqlexec.RunWithOptions(ctx, c.api, warehouseID, statement, execOpts)
	if res.Status == "FAILED" {
		res.Error = cleanErr(errors.New(res.Error))
	}

	// History is a convenience; a failure to record it must not hide the result.
	if fileName == "" && filePath != "" {
		fileName = filepath.Base(filePath)
	}
	_ = queries.AppendHistory(queries.HistoryPath(s.historyDir, profile), queries.HistoryEntry{
		Time:        time.Now().UnixMilli(),
		Statement:   statement,
		WarehouseID: warehouseID,
		ComputeName: warehouseName,
		Kind:        "sql",
		FilePath:    filePath,
		FileName:    fileName,
		Status:      res.Status,
		RowCount:    len(res.Rows),
		DurationMs:  res.DurationMs,
		Error:       res.Error,
	})
	return res
}

func emptyResult(msg string) sqlexec.Result {
	return sqlexec.Result{Status: "FAILED", Error: msg, Columns: []sqlexec.Column{}, Rows: [][]*string{}}
}

// CancelQuery cancels a running statement started with the same runID.
func (s *SQLService) CancelQuery(runID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if cancel, ok := s.running[runID]; ok {
		cancel()
	}
}

// History returns the statements run in a workspace, newest first.
func (s *SQLService) History(profile string) ([]queries.HistoryEntry, error) {
	return queries.ReadHistory(queries.HistoryPath(s.historyDir, profile))
}

func sortFold(names []string) {
	sort.SliceStable(names, func(i, j int) bool {
		return strings.ToLower(names[i]) < strings.ToLower(names[j])
	})
}

// cleanFileErr turns file-system errors into short messages without Go's
// "open /path:" prefix noise.
func cleanFileErr(err error) error {
	if err == nil {
		return nil
	}
	var pe *os.PathError
	if errors.As(err, &pe) {
		name := filepath.Base(pe.Path)
		switch {
		case errors.Is(err, os.ErrNotExist):
			return fmt.Errorf("%s no longer exists", name)
		case errors.Is(err, os.ErrPermission):
			return fmt.Errorf("you do not have permission to access %s", name)
		}
	}
	return err
}
