package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"dbx-desktop/internal/discovery"
	"dbx-desktop/internal/sqlexec"
	"dbx-desktop/internal/workbook"
	"github.com/wailsapp/wails/v3/pkg/application"
)

type WorkbookFile struct {
	Path    string `json:"path"`
	Digest  string `json:"digest"`
	Content string `json:"content"`
}

const maxWorkbook = 4 << 20

func readWorkbook(path string) (WorkbookFile, error) {
	var result WorkbookFile
	if !strings.HasSuffix(strings.ToLower(path), ".dbxbook") {
		return result, errors.New("choose a .dbxbook file")
	}
	f, err := os.Open(path)
	if err != nil {
		return result, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxWorkbook+1))
	if err != nil || len(data) > maxWorkbook || !json.Valid(data) {
		return result, errors.New("invalid or oversized workbook (4 MiB maximum)")
	}
	return WorkbookFile{Path: path, Content: string(data), Digest: fmt.Sprintf("%x", sha256.Sum256(data))}, nil
}

// Only paths selected in a native dialog in this session can be reopened.
// Keep the path and identity together. Never cache SQL or workbook data.
type bookReference struct {
	Identity discovery.Identity
	Path     string
}

func (s *SQLService) rememberBook(id discovery.Identity, path string) {
	if id.User == "" || id.WorkspaceID == "" || id.Profile == "" || path == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ref := bookReference{id, path}
	books := []bookReference{ref}
	for _, old := range s.recentBooks {
		if old != ref && len(books) < 30 {
			books = append(books, old)
		}
	}
	s.recentBooks = books
}

func (s *SQLService) RecentWorkbooks(id discovery.Identity) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var paths []string
	for _, b := range s.recentBooks {
		if id == b.Identity && len(paths) < 3 {
			paths = append(paths, b.Path)
		}
	}
	return paths
}

func (s *SQLService) OpenWorkbook(id discovery.Identity, recent string) (WorkbookFile, error) {
	if recent != "" {
		if !slices.Contains(s.RecentWorkbooks(id), recent) {
			return WorkbookFile{}, errors.New("open this workbook with the file picker")
		}
		f, err := readWorkbook(recent)
		if err == nil {
			s.rememberBook(id, f.Path)
		}
		return f, err
	}
	path, err := application.Get().Dialog.OpenFile().AddFilter("Analysis workbook", "*.dbxbook").CanChooseFiles(true).PromptForSingleSelection()
	if err != nil || path == "" {
		return WorkbookFile{}, err
	}
	f, err := readWorkbook(path)
	if err == nil {
		s.rememberBook(id, f.Path)
	}
	return f, err
}

func saveBook(file WorkbookFile, saveAs bool) (WorkbookFile, error) {
	path := file.Path
	var header struct {
		Version int `json:"version"`
	}
	if !strings.HasSuffix(strings.ToLower(path), ".dbxbook") || len(file.Content) > maxWorkbook || json.Unmarshal([]byte(file.Content), &header) != nil || header.Version != 1 {
		return WorkbookFile{}, errors.New("use a version 1 .dbxbook file under 4 MiB")
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".dbxbook-*")
	if err != nil {
		return WorkbookFile{}, err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.WriteString(file.Content)
	closeErr := tmp.Close()
	if err != nil || closeErr != nil {
		return WorkbookFile{}, errors.New("failed to write workbook")
	}
	// Even an explicit Save As must preserve files written by a newer app.
	old, err := readWorkbook(path)
	if err == nil {
		header.Version = 0
		if json.Unmarshal([]byte(old.Content), &header) != nil || header.Version != 1 {
			return WorkbookFile{}, errors.New("unsupported workbook version, choose a different filename")
		}
		if !saveAs && (old.Digest != file.Digest || file.Digest == "") {
			return WorkbookFile{}, errors.New("file changed or moved, use Save As to preserve both revisions")
		}
	} else if !saveAs || !errors.Is(err, os.ErrNotExist) {
		return WorkbookFile{}, errors.New("cannot verify the existing workbook, choose a different filename")
	}
	if err = os.Rename(tmp.Name(), path); err != nil {
		return WorkbookFile{}, err
	}
	return readWorkbook(path)
}
func (s *SQLService) SaveWorkbook(id discovery.Identity, file WorkbookFile) (WorkbookFile, error) {
	saveAs := file.Path == ""
	if saveAs {
		path, err := application.Get().Dialog.SaveFile().SetFilename("Analysis.dbxbook").AddFilter("Analysis workbook", "*.dbxbook").PromptForSingleSelection()
		if err != nil || path == "" {
			return WorkbookFile{}, err
		}
		file.Path = path
	}
	saved, err := saveBook(file, saveAs)
	if err == nil {
		s.rememberBook(id, saved.Path)
	}
	return saved, err
}

type WorkbookQuery struct {
	Identity  discovery.Identity `json:"identity"`
	Warehouse string             `json:"warehouse"`
	Statement string             `json:"statement"`
	Inputs    []workbook.Input   `json:"inputs"`
	Approved  bool               `json:"approved"`
}

// RunWorkbook never writes history containing parameter values or raw errors.
func (s *WorkspaceService) RunWorkbook(ctx context.Context, q WorkbookQuery) (sqlexec.Result, error) {
	var empty sqlexec.Result
	if !q.Approved || q.Warehouse == "" || q.Identity.WorkspaceID == "" {
		return empty, errors.New("review the query and bind a verified warehouse first")
	}
	params, err := workbook.Validate(q.Statement, q.Inputs)
	if err != nil {
		return empty, err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	id := q.Identity
	c, err := s.verifiedClient(ctx, id.Profile, id.User, id.WorkspaceID, "sql")
	if err != nil {
		return empty, err
	}
	meta, err := s.store.Meta(id.Profile)
	if err != nil {
		return empty, err
	}
	wh, err := c.warehouses.GetById(ctx, q.Warehouse)
	if err != nil || wh.Id != q.Warehouse || wh.State != "RUNNING" {
		return empty, errors.New("choose a running warehouse, refresh will not start compute")
	}
	if s.pool.connected(id.Profile, id.User) != c {
		return empty, errors.New("workspace disconnected")
	}
	r := sqlexec.RunWithOptions(ctx, c.api, q.Warehouse, q.Statement, sqlexec.Options{Parameters: params, RowLimit: meta.Execution.RowLimit, Catalog: meta.Execution.DefaultCatalog, Schema: meta.Execution.DefaultSchema})
	if r.Status != "SUCCEEDED" {
		return empty, errors.New("warehouse query failed or was cancelled, check access, SQL and parameter types")
	}
	return r, nil
}
