package queries

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

const (
	maxTagsPerFile = 20
	maxTagLength   = 40
)

// FileMeta holds user-assigned metadata for a scratchpad file.
type FileMeta struct {
	Tags []string `json:"tags,omitempty"`
}

type metaDoc struct {
	Files map[string]FileMeta `json:"files"`
}

type metaCacheEntry struct {
	info     os.FileInfo
	notExist bool
	doc      metaDoc
}

// MetaStore persists per-profile scratchpad tags next to app settings.
// A single MetaStore can be safely shared across services.
type MetaStore struct {
	dir   string
	mu    sync.Mutex
	cache map[string]metaCacheEntry
}

// NewMetaStore returns a MetaStore rooted at dir.
func NewMetaStore(dir string) *MetaStore {
	return &MetaStore{dir: dir, cache: map[string]metaCacheEntry{}}
}

func (m *MetaStore) filePath(profile string) string {
	return filepath.Join(m.dir, safeName(profile)+".json")
}

func cloneMetaDoc(src metaDoc) metaDoc {
	out := metaDoc{Files: make(map[string]FileMeta, len(src.Files))}
	for k, v := range src.Files {
		var tags []string
		if len(v.Tags) > 0 {
			tags = make([]string, len(v.Tags))
			copy(tags, v.Tags)
		}
		out.Files[k] = FileMeta{Tags: tags}
	}
	return out
}

func sameFileInfo(a, b os.FileInfo) bool {
	return a != nil && b != nil && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime()) && os.SameFile(a, b)
}

func (m *MetaStore) read(profile string) (metaDoc, error) {
	doc := metaDoc{Files: map[string]FileMeta{}}
	if m == nil || m.dir == "" {
		return doc, nil
	}
	p := m.filePath(profile)
	info, statErr := os.Stat(p)
	if m.cache != nil {
		if ent, ok := m.cache[p]; ok {
			if (statErr == nil && !ent.notExist && sameFileInfo(info, ent.info)) ||
				(errors.Is(statErr, os.ErrNotExist) && ent.notExist) {
				return cloneMetaDoc(ent.doc), nil
			}
		}
	}
	if errors.Is(statErr, os.ErrNotExist) {
		if m.cache == nil {
			m.cache = map[string]metaCacheEntry{}
		}
		m.cache[p] = metaCacheEntry{notExist: true, doc: cloneMetaDoc(doc)}
		return doc, nil
	}
	b, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return doc, nil
	}
	if err != nil {
		return doc, err
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		return metaDoc{Files: map[string]FileMeta{}}, nil
	}
	if doc.Files == nil {
		doc.Files = map[string]FileMeta{}
	}
	if statErr == nil {
		if m.cache == nil {
			m.cache = map[string]metaCacheEntry{}
		}
		m.cache[p] = metaCacheEntry{info: info, doc: cloneMetaDoc(doc)}
	}
	return doc, nil
}

func (m *MetaStore) write(profile string, doc metaDoc) error {
	if m == nil || m.dir == "" {
		return nil
	}
	if err := os.MkdirAll(m.dir, 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	p := m.filePath(profile)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		delete(m.cache, p)
		return err
	}
	if info, err := os.Stat(p); err == nil {
		if m.cache == nil {
			m.cache = map[string]metaCacheEntry{}
		}
		m.cache[p] = metaCacheEntry{info: info, doc: cloneMetaDoc(doc)}
	} else {
		delete(m.cache, p)
	}
	return nil
}

// NormalizeTags cleans, deduplicates, and sorts a slice of tags.
func NormalizeTags(in []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(in))
	for _, raw := range in {
		t := strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(raw), "#"))
		t = strings.ToLower(t)
		if t == "" {
			continue
		}
		if len(t) > maxTagLength {
			t = t[:maxTagLength]
		}
		if seen[t] {
			continue
		}
		seen[t] = true
		out = append(out, t)
		if len(out) >= maxTagsPerFile {
			break
		}
	}
	sort.Strings(out)
	return out
}

// GetTags returns the normalized tags for one file path.
func (m *MetaStore) GetTags(profile, path string) []string {
	if m == nil || path == "" {
		return []string{}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	doc, err := m.read(profile)
	if err != nil {
		return []string{}
	}
	meta, ok := doc.Files[filepath.Clean(path)]
	if !ok || len(meta.Tags) == 0 {
		return []string{}
	}
	out := make([]string, len(meta.Tags))
	copy(out, meta.Tags)
	return out
}

// SetTags replaces the tags for one file path and returns the saved tags.
func (m *MetaStore) SetTags(profile, path string, tags []string) ([]string, error) {
	norm := NormalizeTags(tags)
	if m == nil || path == "" {
		return norm, nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	doc, err := m.read(profile)
	if err != nil {
		return nil, err
	}
	key := filepath.Clean(path)
	if len(norm) == 0 {
		delete(doc.Files, key)
	} else {
		doc.Files[key] = FileMeta{Tags: norm}
	}
	if err := m.write(profile, doc); err != nil {
		return nil, err
	}
	return norm, nil
}

// Rename moves metadata from oldPath to newPath when a file is renamed or moved.
func (m *MetaStore) Rename(profile, oldPath, newPath string) error {
	if m == nil || oldPath == "" || newPath == "" {
		return nil
	}
	oldKey, newKey := filepath.Clean(oldPath), filepath.Clean(newPath)
	if oldKey == newKey {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	doc, err := m.read(profile)
	if err != nil {
		return err
	}
	meta, ok := doc.Files[oldKey]
	if !ok {
		return nil
	}
	delete(doc.Files, oldKey)
	doc.Files[newKey] = meta
	return m.write(profile, doc)
}

// Delete removes metadata for deleted paths.
func (m *MetaStore) Delete(profile string, paths ...string) error {
	if m == nil || len(paths) == 0 {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	doc, err := m.read(profile)
	if err != nil {
		return err
	}
	changed := false
	for _, p := range paths {
		key := filepath.Clean(p)
		if _, ok := doc.Files[key]; ok {
			delete(doc.Files, key)
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return m.write(profile, doc)
}

// Apply attaches stored tags to each File in files.
func (m *MetaStore) Apply(profile string, files []File) []File {
	if m == nil || len(files) == 0 {
		return files
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	doc, err := m.read(profile)
	if err != nil {
		return files
	}
	for i := range files {
		if meta, ok := doc.Files[filepath.Clean(files[i].Path)]; ok && len(meta.Tags) > 0 {
			tags := make([]string, len(meta.Tags))
			copy(tags, meta.Tags)
			files[i].Tags = tags
		}
	}
	return files
}

// AllTags returns every unique tag across the provided files (or all stored
// metadata for profile when files is nil), sorted alphabetically.
func (m *MetaStore) AllTags(profile string, files []File) []string {
	seen := map[string]bool{}
	if files != nil {
		for _, f := range files {
			for _, t := range f.Tags {
				seen[t] = true
			}
		}
	} else if m != nil {
		m.mu.Lock()
		doc, _ := m.read(profile)
		m.mu.Unlock()
		for _, meta := range doc.Files {
			for _, t := range meta.Tags {
				seen[t] = true
			}
		}
	}
	out := make([]string, 0, len(seen))
	for t := range seen {
		out = append(out, t)
	}
	sort.Strings(out)
	return out
}

// Search filters files by requiredTags (all must match) and query (case-insensitive
// match against filename, tags, or file contents). When matched by file content,
// Snippet is populated with the first matching line.
func Search(files []File, query string, requiredTags []string) []File {
	q := strings.ToLower(strings.TrimSpace(query))
	req := NormalizeTags(requiredTags)
	if q == "" && len(req) == 0 {
		return files
	}
	out := make([]File, 0, len(files))
	for _, f := range files {
		if len(req) > 0 && !hasAllTags(f.Tags, req) {
			continue
		}
		if q == "" {
			out = append(out, f)
			continue
		}
		if strings.Contains(strings.ToLower(f.Name), q) || anyTagMatches(f.Tags, q) {
			out = append(out, f)
			continue
		}
		if snippet, ok := searchContent(f.Path, q); ok {
			f.Snippet = snippet
			out = append(out, f)
		}
	}
	return out
}

func hasAllTags(have, want []string) bool {
	if len(have) < len(want) {
		return false
	}
	set := make(map[string]bool, len(have))
	for _, t := range have {
		set[strings.ToLower(t)] = true
	}
	for _, w := range want {
		if !set[w] {
			return false
		}
	}
	return true
}

func anyTagMatches(tags []string, q string) bool {
	for _, t := range tags {
		if strings.Contains(strings.ToLower(t), q) {
			return true
		}
	}
	return false
}

func searchContent(path, q string) (string, bool) {
	st, err := os.Stat(path)
	if err != nil || st.Size() > maxFileBytes {
		return "", false
	}
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 16<<10), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		if strings.Contains(strings.ToLower(line), q) {
			s := strings.TrimSpace(line)
			if len(s) > 120 {
				s = s[:120] + "…"
			}
			return s, true
		}
	}
	return "", false
}
