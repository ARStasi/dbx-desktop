package projects

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

type Match struct {
	Path    string `json:"path"`
	Count   int    `json:"count"`
	Line    int    `json:"line"`
	Preview string `json:"preview"`
	Digest  string `json:"digest"`
}

type SearchResult struct {
	Matches []Match `json:"matches"`
	Limited bool    `json:"limited"`
	Scanned int     `json:"scanned"`
}

type Edit struct {
	Path     string
	Expected string
	Data     []byte
}

const fileLimit = 2 << 20

var sensitiveName = regexp.MustCompile("(?i)(secret|credential|passw(or)?d|token|private.key|id_rsa|id_ed25519|databrickscfg|[.]pem$|[.]key$|[.]env)")
var sensitiveText = regexp.MustCompile("(?i)(-----BEGIN .{0,32}PRIVATE KEY|dapi[a-f0-9]{20,}|(password|passwd|token|secret|api.?key)\\s*[:=]\\s*['\"][^'\"]+['\"])")

func sourcePath(rel string) bool {
	if !fs.ValidPath(rel) || strings.ContainsAny(rel, "\\:") || sensitiveName.MatchString(rel) {
		return false
	}
	for _, part := range strings.Split(rel, "/") {
		if skipDirs[part] || strings.HasPrefix(part, ".") && part != ".github" && part != ".dbx-desktop" {
			return false
		}
	}
	switch strings.ToLower(path.Ext(rel)) {
	case ".py", ".sql", ".yml", ".yaml", ".md", ".json", ".txt", ".toml", ".scala", ".r", ".sh", ".csv", ".ini", ".cfg", ".js", ".ts":
		return true
	}
	return false
}

func AllowedSource(rel string, data []byte) bool {
	return sourcePath(rel) && len(data) <= fileLimit && utf8.Valid(data) && !bytes.Contains(data, []byte{0}) && !sensitiveText.Match(data)
}

func FileDigest(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

// Read only ordinary source files rooted in this checkout. A symbolic link,
// including at a directory boundary, is never an eligible replacement.
func readSource(root *os.Root, rel string) ([]byte, fs.FileMode, error) {
	return readSourceChecked(root, rel, nil)
}

func readSourceChecked(root *os.Root, rel string, safeDirs map[string]bool) ([]byte, fs.FileMode, error) {
	if !sourcePath(rel) {
		return nil, 0, errors.New("excluded path")
	}
	for prefix := rel; prefix != "."; prefix = path.Dir(prefix) {
		if safeDirs != nil && prefix != rel && safeDirs[prefix] {
			break
		}
		st, e := root.Lstat(filepath.FromSlash(prefix))
		if e != nil || st.Mode()&os.ModeSymlink != 0 {
			return nil, 0, errors.New("unavailable or linked file")
		}
	}
	if safeDirs != nil {
		for dir := path.Dir(rel); dir != "." && !safeDirs[dir]; dir = path.Dir(dir) {
			safeDirs[dir] = true
		}
	}
	f, err := root.Open(filepath.FromSlash(rel))
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > fileLimit {
		return nil, 0, errors.New("not a regular source file")
	}
	b, err := io.ReadAll(io.LimitReader(f, fileLimit+1))
	if err != nil || !AllowedSource(rel, b) {
		return nil, 0, errors.New("excluded source")
	}
	return b, st.Mode().Perm(), nil
}

func Search(ctx context.Context, dir, term, filter string) (SearchResult, error) {
	var result SearchResult
	if term == "" || len(term) > 1024 || strings.ContainsAny(term, "\r\n") {
		return result, errors.New("enter a single-line search term (up to 1024 bytes)")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return result, err
	}
	defer root.Close()
	var included map[string]bool
	// Git applies nested ignore files, global exclusions and repository excludes.
	if _, gitErr := exec.LookPath("git"); gitErr == nil {
		args := []string{"-c", "core.fsmonitor=false"}
		if _, err := root.Stat(".git"); os.IsNotExist(err) {
			// Honor .gitignore even in a project that has not been initialized.
			// A temporary empty index keeps all Git writes outside the project.
			tmp, e := os.MkdirTemp("", "dbx-index-*")
			if e != nil {
				return result, e
			}
			defer os.RemoveAll(tmp)
			if e = exec.CommandContext(ctx, "git", "init", "--bare", "--template=", tmp).Run(); e != nil {
				return result, errors.New("could not create temporary Git index")
			}
			args = append(args, "--git-dir="+tmp, "--work-tree="+dir)
		}
		args = append(args, "ls-files", "-coz", "--exclude-standard", "--", ".")
		cmd := exec.CommandContext(ctx, "git", args...)
		cmd.Dir = dir
		list, e := cmd.Output()
		if e != nil {
			return result, errors.New("cannot determine Git exclusions")
		}
		included = map[string]bool{}
		for _, file := range strings.Split(string(list), "\x00") {
			included[file] = true
		}
	}
	var total int
	lowerFilter := strings.ToLower(filter)
	termBytes := []byte(term)
	newlineByte := []byte("\n")
	safeDirs := map[string]bool{}
	err = fs.WalkDir(root.FS(), ".", func(rel string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			result.Limited = true
			return nil
		}
		if d.IsDir() {
			if skipDirs[d.Name()] || rel != "." && strings.HasPrefix(d.Name(), ".") && d.Name() != ".dbx-desktop" && d.Name() != ".github" {
				return fs.SkipDir
			}
			if included == nil {
				if _, e := root.Stat(path.Join(rel, ".gitignore")); e == nil {
					return errors.New("Git is required to honor project .gitignore rules before searching")
				}
			}
			return nil
		}
		if !d.Type().IsRegular() || included != nil && !included[rel] || (lowerFilter != "" && !strings.Contains(strings.ToLower(rel), lowerFilter)) || !sourcePath(rel) {
			return nil
		}
		b, _, err := readSourceChecked(root, rel, safeDirs)
		if err != nil {
			return nil
		}
		result.Scanned++
		total += len(b)
		if total > 64<<20 || result.Scanned > 10000 {
			result.Limited = true
			return fs.SkipAll
		}
		at := bytes.Index(b, termBytes)
		if at < 0 {
			return nil
		}
		lo, hi := max(0, at-80), min(len(b), at+len(termBytes)+80)
		result.Matches = append(result.Matches, Match{Path: rel, Count: bytes.Count(b, termBytes), Line: 1 + bytes.Count(b[:at], newlineByte), Preview: string(b[lo:hi]), Digest: FileDigest(b)})
		if len(result.Matches) >= 200 {
			result.Limited = true
			return fs.SkipAll
		}
		return nil
	})
	return result, err
}

func Replace(root *os.Root, m Match, find, replacement string) (Edit, error) {
	var empty Edit
	data, _, err := readSource(root, m.Path)
	if err != nil || FileDigest(data) != m.Digest {
		return empty, errors.New("source changed")
	}
	n := bytes.Count(data, []byte(find))
	if find == "" || n == 0 || len(data)+n*(len(replacement)-len(find)) > fileLimit {
		return empty, errors.New("invalid replacement or result exceeds 2 MiB")
	}
	updated := bytes.ReplaceAll(data, []byte(find), []byte(replacement))
	if !AllowedSource(m.Path, updated) {
		return empty, errors.New("unsupported or sensitive replacement")
	}
	return WriteEdit(root, Edit{Path: m.Path, Expected: m.Digest, Data: updated})
}

func WriteEdit(root *os.Root, edit Edit) (Edit, error) {
	var empty Edit
	before, mode, err := readSource(root, edit.Path)
	if err != nil || FileDigest(before) != edit.Expected {
		return empty, errors.New("changed since review")
	}
	tmp := filepath.Join(filepath.Dir(edit.Path), ".dbx-edit-"+rand.Text())
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return empty, err
	}
	defer root.Remove(tmp)
	_, err = f.Write(edit.Data)
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		return empty, errors.New("cannot write edit")
	}
	check, _, err := readSource(root, edit.Path)
	if err != nil || FileDigest(check) != edit.Expected {
		return empty, errors.New("changed during edit")
	}
	if err = root.Rename(tmp, filepath.FromSlash(edit.Path)); err != nil {
		return empty, err
	}
	return Edit{Path: edit.Path, Expected: FileDigest(edit.Data), Data: before}, nil
}
