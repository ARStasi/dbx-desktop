// Package wsfiles keeps local copies of SQL files and Python notebooks saved
// in a Databricks workspace. Each copy is a plain .sql file the scratchpad edits and saves
// locally as usual; an index records which workspace file it came from and
// what that file looked like when it was last downloaded or uploaded, so the
// app can tell local edits apart from changes made in Databricks.
package wsfiles

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// RecentKeep is how many workspace files the index remembers.
const RecentKeep = 50

// Link ties a local copy to its workspace file.
type Link struct {
	RemotePath string `json:"remotePath"`
	// ModifiedAt is the workspace file's modified time, in Unix milliseconds,
	// when the copy was last downloaded or uploaded.
	ModifiedAt int64 `json:"modifiedAt"`
	// Hash is the SHA-256 of the content at that time. A local copy whose
	// hash differs has edits that are not in the workspace.
	Hash string `json:"hash"`
	// Opened is when the file was last opened or saved, in Unix milliseconds.
	Opened int64 `json:"opened"`
	// Kind distinguishes workspace notebooks ("notebook" or "") from raw workspace
	// files ("file") in a notebook mirror.
	Kind string `json:"kind,omitempty"`
}

type index struct {
	// LastFolder is the workspace folder the last file was saved to.
	LastFolder string          `json:"lastFolder,omitempty"`
	Files      map[string]Link `json:"files"`
}

// Mirror holds one workspace's local copies under a root folder.
type Mirror struct {
	root string
	// notebooks is set for a mirror of notebooks, whose workspace paths have
	// no extension and whose local copies are .py source files.
	notebooks bool
	mu        sync.Mutex

	cacheValid    bool
	cacheNotExist bool
	cacheInfo     os.FileInfo
	cached        index
	byLocal       map[string]string
}

// New returns the mirror of .sql files rooted at root. Nothing is created
// until a file is written.
func New(root string) *Mirror { return &Mirror{root: root} }

// NewNotebooks returns the mirror of Python notebooks rooted at root.
func NewNotebooks(root string) *Mirror { return &Mirror{root: root, notebooks: true} }

// NotebookExt is the extension of a notebook's local copy.
const NotebookExt = ".py"

// CleanNotebookPath checks a workspace notebook path and normalizes it.
func CleanNotebookPath(p string) (string, error) {
	p = strings.TrimSpace(p)
	if !strings.HasPrefix(p, "/") {
		return "", errors.New("the workspace path must start with /")
	}
	p = path.Clean(p)
	if p == "/" || strings.Contains(p, "\\") {
		return "", fmt.Errorf("%s is not a valid notebook path", p)
	}
	return p, nil
}

// JoinNotebookName adds a notebook name to a workspace folder. A trailing .py
// is dropped, since notebooks have no extension in the workspace.
func JoinNotebookName(folder, name string) (string, error) {
	folder, err := CleanFolder(folder)
	if err != nil {
		return "", err
	}
	name = strings.TrimSpace(name)
	if strings.EqualFold(path.Ext(name), NotebookExt) {
		name = strings.TrimSpace(name[:len(name)-len(NotebookExt)])
	}
	if name == "" {
		return "", errors.New("enter a notebook name")
	}
	if strings.ContainsAny(name, `/\`) || name == "." || name == ".." {
		return "", errors.New(`the notebook name cannot contain / or \`)
	}
	return CleanNotebookPath(path.Join(folder, name))
}

// CleanPyFilePath checks a workspace path for a plain .py workspace file.
func CleanPyFilePath(p string) (string, error) {
	p = strings.TrimSpace(p)
	if !strings.HasPrefix(p, "/") {
		return "", errors.New("the workspace path must start with /")
	}
	p = path.Clean(p)
	if p == "/" || strings.Contains(p, "\\") {
		return "", fmt.Errorf("%s is not a valid workspace file path", p)
	}
	if !strings.EqualFold(path.Ext(p), NotebookExt) {
		return "", errors.New("only .py files can be saved as Python workspace files")
	}
	return p, nil
}

// JoinPyFileName adds a Python script file name to a workspace folder, adding
// .py when missing.
func JoinPyFileName(folder, name string) (string, error) {
	folder, err := CleanFolder(folder)
	if err != nil {
		return "", err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("enter a file name")
	}
	if strings.ContainsAny(name, `/\`) || name == "." || name == ".." {
		return "", errors.New(`the file name cannot contain / or \`)
	}
	if !strings.EqualFold(path.Ext(name), NotebookExt) {
		name += NotebookExt
	}
	return CleanPyFilePath(path.Join(folder, name))
}

func (m *Mirror) clean(remotePath string) (string, error) {
	if m.notebooks {
		return CleanNotebookPath(remotePath)
	}
	return CleanRemotePath(remotePath)
}

// Hash returns the hash stored in a Link for content.
func Hash(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

// CleanRemotePath checks a workspace path for a SQL file and normalizes it.
func CleanRemotePath(p string) (string, error) {
	p = strings.TrimSpace(p)
	if !strings.HasPrefix(p, "/") {
		return "", errors.New("the workspace path must start with /")
	}
	p = path.Clean(p)
	if p == "/" || strings.Contains(p, "\\") {
		return "", fmt.Errorf("%s is not a valid workspace file path", p)
	}
	if !strings.EqualFold(path.Ext(p), ".sql") {
		return "", errors.New("only .sql files can be opened in the scratchpad")
	}
	return p, nil
}

// CleanFolder checks a workspace folder path and normalizes it.
func CleanFolder(p string) (string, error) {
	p = strings.TrimSpace(p)
	if !strings.HasPrefix(p, "/") {
		return "", errors.New("the workspace folder must start with /")
	}
	return path.Clean(p), nil
}

// JoinName adds a file name to a workspace folder, adding .sql when missing.
func JoinName(folder, name string) (string, error) {
	folder, err := CleanFolder(folder)
	if err != nil {
		return "", err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("enter a file name")
	}
	if strings.ContainsAny(name, `/\`) || name == "." || name == ".." {
		return "", errors.New(`the file name cannot contain / or \`)
	}
	if !strings.EqualFold(path.Ext(name), ".sql") {
		name += ".sql"
	}
	return CleanRemotePath(path.Join(folder, name))
}

// LocalPath is where the local copy of a workspace file lives.
func (m *Mirror) LocalPath(remotePath string) (string, error) {
	return m.LocalPathKind(remotePath, "")
}

// LocalPathKind is where the local copy of a workspace item lives. Raw .py
// workspace files in a notebook mirror live under "raw/" so they never collide
// with a Databricks notebook of the same base name under "files/".
func (m *Mirror) LocalPathKind(remotePath, kind string) (string, error) {
	if m.notebooks && kind == "file" {
		p, err := CleanPyFilePath(remotePath)
		if err != nil {
			return "", err
		}
		parts := strings.Split(strings.TrimPrefix(p, "/"), "/")
		for i, s := range parts {
			parts[i] = safeSegment(s)
		}
		return filepath.Join(append([]string{m.root, "raw"}, parts...)...), nil
	}
	p, err := m.clean(remotePath)
	if err != nil {
		return "", err
	}
	parts := strings.Split(strings.TrimPrefix(p, "/"), "/")
	for i, s := range parts {
		parts[i] = safeSegment(s)
	}
	if m.notebooks {
		parts[len(parts)-1] += NotebookExt
	}
	return filepath.Join(append([]string{m.root, "files"}, parts...)...), nil
}

// safeSegment makes one workspace path segment usable as a file or folder
// name on both macOS and Windows.
func safeSegment(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < 32 || strings.ContainsRune(`<>:"/\|?*`, r) {
			return '_'
		}
		return r
	}, s)
	// Windows drops trailing dots and spaces from names.
	if t := strings.TrimRight(s, " ."); t != s {
		s = t + "_"
	}
	if s == "" {
		return "_"
	}
	return s
}

func (m *Mirror) indexPath() string { return filepath.Join(m.root, "index.json") }

func cloneIndex(ix index) index {
	out := index{
		LastFolder: ix.LastFolder,
		Files:      make(map[string]Link, len(ix.Files)),
	}
	for k, v := range ix.Files {
		out.Files[k] = v
	}
	return out
}

func (m *Mirror) buildReverseIndex(ix index) map[string]string {
	rev := make(map[string]string, len(ix.Files))
	for _, l := range ix.Files {
		if p, err := m.LocalPathKind(l.RemotePath, l.Kind); err == nil {
			rev[filepath.Clean(p)] = l.RemotePath
		}
	}
	return rev
}

func sameMirrorStat(a, b os.FileInfo) bool {
	return a != nil && b != nil && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime()) && os.SameFile(a, b)
}

func (m *Mirror) read() (index, error) {
	p := m.indexPath()
	info, statErr := os.Stat(p)
	if statErr == nil && m.cacheValid && !m.cacheNotExist && sameMirrorStat(info, m.cacheInfo) {
		return cloneIndex(m.cached), nil
	}
	if errors.Is(statErr, os.ErrNotExist) && m.cacheValid && m.cacheNotExist {
		return cloneIndex(m.cached), nil
	}

	ix := index{Files: map[string]Link{}}
	if errors.Is(statErr, os.ErrNotExist) {
		m.cached = cloneIndex(ix)
		m.byLocal = map[string]string{}
		m.cacheValid = true
		m.cacheNotExist = true
		m.cacheInfo = nil
		return ix, nil
	}
	b, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return ix, nil
	}
	if err != nil {
		return ix, err
	}
	if err := json.Unmarshal(b, &ix); err != nil {
		// A damaged index only loses the links; the copies stay on disk.
		return index{Files: map[string]Link{}}, nil
	}
	if ix.Files == nil {
		ix.Files = map[string]Link{}
	}
	if statErr == nil {
		m.cached = cloneIndex(ix)
		m.byLocal = m.buildReverseIndex(ix)
		m.cacheValid = true
		m.cacheNotExist = false
		m.cacheInfo = info
	}
	return ix, nil
}

func (m *Mirror) write(ix index) error {
	// Forget the oldest links beyond RecentKeep. Their copies stay on disk.
	if len(ix.Files) > RecentKeep {
		links := make([]Link, 0, len(ix.Files))
		for _, l := range ix.Files {
			links = append(links, l)
		}
		sort.Slice(links, func(i, j int) bool { return links[i].Opened > links[j].Opened })
		for _, l := range links[RecentKeep:] {
			delete(ix.Files, l.RemotePath)
		}
	}
	if err := os.MkdirAll(m.root, 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(ix, "", "  ")
	if err != nil {
		return err
	}
	p := m.indexPath()
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		m.cacheValid = false
		return err
	}
	if info, err := os.Stat(p); err == nil {
		m.cached = cloneIndex(ix)
		m.byLocal = m.buildReverseIndex(ix)
		m.cacheValid = true
		m.cacheNotExist = false
		m.cacheInfo = info
	} else {
		m.cacheValid = false
	}
	return nil
}

// Get returns the link for a workspace path.
func (m *Mirror) Get(remotePath string) (Link, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	ix, err := m.read()
	if err != nil {
		return Link{}, false, err
	}
	l, ok := ix.Files[remotePath]
	return l, ok, nil
}

// Lookup finds the link whose local copy is at localPath in O(1) time.
func (m *Mirror) Lookup(localPath string) (Link, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	ix, err := m.read()
	if err != nil {
		return Link{}, false, err
	}
	clean := filepath.Clean(localPath)
	if m.cacheValid && m.byLocal != nil {
		if remotePath, ok := m.byLocal[clean]; ok {
			if l, ok := ix.Files[remotePath]; ok {
				return l, true, nil
			}
		}
		return Link{}, false, nil
	}
	for _, l := range ix.Files {
		if p, err := m.LocalPathKind(l.RemotePath, l.Kind); err == nil && samePath(p, localPath) {
			return l, true, nil
		}
	}
	return Link{}, false, nil
}

func samePath(a, b string) bool {
	return filepath.Clean(a) == filepath.Clean(b)
}

// Put saves a link.
func (m *Mirror) Put(l Link) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	ix, err := m.read()
	if err != nil {
		return err
	}
	ix.Files[l.RemotePath] = l
	return m.write(ix)
}

// Recent returns the links, most recently opened first.
func (m *Mirror) Recent() ([]Link, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	ix, err := m.read()
	if err != nil {
		return nil, err
	}
	out := make([]Link, 0, len(ix.Files))
	for _, l := range ix.Files {
		out = append(out, l)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Opened > out[j].Opened })
	return out, nil
}

// LastFolder returns the workspace folder the last file was saved to.
func (m *Mirror) LastFolder() (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	ix, err := m.read()
	return ix.LastFolder, err
}

// SetLastFolder remembers the folder a file was saved to.
func (m *Mirror) SetLastFolder(folder string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	ix, err := m.read()
	if err != nil {
		return err
	}
	ix.LastFolder = folder
	return m.write(ix)
}

// Within reports whether path is inside dir.
func Within(dir, p string) bool {
	rel, err := filepath.Rel(dir, p)
	if err != nil || rel == "." || filepath.IsAbs(rel) {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
