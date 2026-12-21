package projects

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const ChecksPath = ".dbx-desktop/tests.json"

type Check struct {
	Name       string            `json:"name"`
	Kind       string            `json:"kind"`
	Path       string            `json:"path"`
	Assertion  string            `json:"assertion,omitempty"`
	Expected   string            `json:"expected,omitempty"`
	Column     string            `json:"column,omitempty"`
	Parameters map[string]string `json:"parameters,omitempty"`
	Stages     []string          `json:"stages,omitempty"`
	Timeout    int               `json:"timeout,omitempty"`
}

type TestManifest struct {
	Version int     `json:"version"`
	Tests   []Check `json:"tests"`
}

var testID = regexp.MustCompile("^[a-zA-Z_][a-zA-Z_0-9.-]{0,100}$")

// TestInputs fingerprints the whole source tree, not just test files. Never
// follow symlinks into a different checkout or include generated caches.
func TestInputs(root string) (string, []string, error) {
	h := sha256.New()
	var tests []string
	var size int64
	dir, err := os.OpenRoot(root)
	if err != nil {
		return "", nil, err
	}
	defer dir.Close()
	err = fs.WalkDir(dir.FS(), ".", func(rel string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if skipDirs[d.Name()] || d.Name() == ".ruff_cache" {
				return fs.SkipDir
			}
			return nil
		}
		if d.Name() == ".DS_Store" || d.Name() == ".coverage" || strings.HasSuffix(d.Name(), ".pyc") {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("cannot verify special file %s", rel)
		}
		f, err := dir.Open(rel)
		if err != nil {
			return err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return err
		}
		size += info.Size()
		if size > 512<<20 {
			return errors.New("test snapshot exceeds 512 MiB")
		}
		fmt.Fprintf(h, "%q %d %d\n", rel, info.Mode(), info.Size())
		if _, err = io.Copy(h, f); err != nil {
			return err
		}
		if strings.HasSuffix(rel, ".py") && (strings.HasPrefix(d.Name(), "test_") || strings.HasSuffix(rel, "_test.py")) {
			tests = append(tests, rel)
		}
		return nil
	})
	return fmt.Sprintf("%x", h.Sum(nil)), tests, err
}

func LoadChecks(root, stage string, discovered []string) ([]Check, error) {
	dir, err := os.OpenRoot(root)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	var m TestManifest
	raw, err := dir.ReadFile(ChecksPath)
	if err == nil {
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&m) != nil || m.Version != 1 || decoder.Decode(new(any)) != io.EOF {
			return nil, errors.New("invalid version 1 test manifest in " + ChecksPath)
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	checks := []Check{}
	seen := map[string]bool{"pytest": true}
	for _, c := range m.Tests {
		if !testID.MatchString(c.Name) || seen[c.Name] || c.Timeout < 0 || c.Timeout > 3600 {
			return nil, errors.New("test names must be unique identifiers and timeouts must be 0–3600 seconds")
		}
		seen[c.Name] = true
		if len(c.Stages) > 0 && !slices.Contains(c.Stages, stage) {
			continue
		}
		if !fs.ValidPath(c.Path) || strings.HasPrefix(c.Path, "-") || strings.Contains(c.Path, "\\") {
			return nil, fmt.Errorf("%s needs a relative path", c.Name)
		}
		for _, part := range strings.Split(c.Path, "/") {
			if skipDirs[part] || part == ".ruff_cache" || part == ".DS_Store" || part == ".coverage" || strings.HasSuffix(part, ".pyc") {
				return nil, fmt.Errorf("%s is not included in the project evidence snapshot", c.Name)
			}
		}
		info, e := dir.Stat(c.Path)
		if e != nil || (!info.Mode().IsRegular() && !(info.IsDir() && c.Kind == "pytest")) {
			return nil, fmt.Errorf("unavailable test input %s", c.Path)
		}
		if !info.IsDir() && info.Size() > 5<<20 {
			return nil, fmt.Errorf("%s exceeds 5 MiB", c.Path)
		}
		switch c.Kind {
		case "pytest":
		case "notebook":
			if filepath.Ext(c.Path) != ".py" {
				return nil, errors.New("notebook tests require a Python source file")
			}
			for k := range c.Parameters {
				if !testID.MatchString(k) || sensitiveParamRe.MatchString(k) {
					return nil, errors.New("use non-sensitive notebook parameter names only")
				}
			}
		case "sql":
			if !slices.Contains([]string{"rows", "unique", "not_null", "scalar"}, c.Assertion) {
				return nil, errors.New("SQL assertion must be rows, unique, not_null or scalar")
			}
			if (c.Assertion == "unique" || c.Assertion == "not_null") && !testID.MatchString(c.Column) {
				return nil, errors.New("SQL column assertion needs a column name")
			}
		default:
			return nil, errors.New("test kind must be pytest, sql or notebook")
		}
		if c.Timeout == 0 {
			c.Timeout = 300
		}
		checks = append(checks, c)
	}
	if len(discovered) > 0 {
		checks = append(checks, Check{Name: "pytest", Kind: "pytest", Path: ".", Timeout: 300})
		for _, p := range discovered {
			checks = append(checks, Check{Name: "pytest:" + p, Kind: "pytest", Path: p, Timeout: 300})
		}
	}
	return checks, nil
}

var (
	sensitiveParamRe = regexp.MustCompile("(?i)password|token|secret|credential|api.?key")
	selectPrefixRe   = regexp.MustCompile("(?i)^select\\b")
)

func AssertionSQL(c Check, sql string) (string, string, error) {
	sql = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(sql), ";"))
	if !selectPrefixRe.MatchString(sql) || strings.Contains(sql, ";") {
		return "", "", errors.New("SQL checks accept a single SELECT")
	}
	value := "COUNT(*)"
	want := c.Expected
	switch c.Assertion {
	case "scalar":
		return sql, want, nil
	case "rows":
	case "unique":
		value = "COUNT(*) - COUNT(DISTINCT `" + c.Column + "`)"
		want = "0"
	case "not_null":
		value = "COUNT(*) - COUNT(`" + c.Column + "`)"
		want = "0"
	default:
		return "", "", errors.New("unsupported SQL assertion")
	}
	return "SELECT " + value + " FROM (\n" + sql + "\n) AS checked_rows", want, nil
}

// CheckValue resolves stage-level overrides for local checks and CI alike.
func (st StageConfig) CheckValue(name, fallback string) string {
	if v := st.Variables[name]; v != "" {
		return v
	}
	return fallback
}
