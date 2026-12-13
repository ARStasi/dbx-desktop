package main

import (
	"context"
	"crypto/rand"
	"dbx-desktop/internal/projects"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"
)

type SearchReview struct {
	Result projects.SearchResult `json:"result"`
	Ticket string                `json:"ticket"`
}
type ProjectEdits struct {
	Changed   []string `json:"changed"`
	Conflicts []string `json:"conflicts"`
	Undo      string   `json:"undo"`
}
type projectReview struct {
	project, root, find, replacement string
	matches                          []projects.Match
	undo                             []projects.Edit
	expires                          time.Time
}

func (s *ProjectService) rememberReview(r projectReview) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.reviews == nil {
		s.reviews = map[string]projectReview{}
	}
	for k, v := range s.reviews {
		if time.Now().After(v.expires) || r.project == v.project && (len(r.undo) > 0) == (len(v.undo) > 0) {
			delete(s.reviews, k)
		}
	}
	key := rand.Text()
	r.expires = time.Now().Add(20 * time.Minute)
	s.reviews[key] = r
	return key
}
func (s *ProjectService) SearchProject(ctx context.Context, id, find, replacement, filter string) (SearchReview, error) {
	var review SearchReview
	e, err := s.findEntry(id)
	if err != nil {
		return review, err
	}
	if len(replacement) > 8192 {
		return review, errors.New("replacement too long")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	review.Result, err = projects.Search(ctx, e.Path, find, filter)
	if err == nil && len(review.Result.Matches) > 0 {
		review.Ticket = s.rememberReview(projectReview{project: id, root: e.Path, find: find, replacement: replacement, matches: review.Result.Matches})
	}
	return review, err
}
func (s *ProjectService) ApplyProjectEdits(ticket string, paths []string, confirmed bool) (ProjectEdits, error) {
	var result ProjectEdits
	s.mu.Lock()
	r, ok := s.reviews[ticket]
	delete(s.reviews, ticket)
	s.mu.Unlock()
	if !ok || time.Now().After(r.expires) || !confirmed {
		return result, errors.New("preview and confirm changes again")
	}
	e, err := s.findEntry(r.project)
	if err != nil || r.root != e.Path {
		return result, errors.New("project changed")
	}
	root, err := os.OpenRoot(r.root)
	if err != nil {
		return result, err
	}
	defer root.Close()
	var undo []projects.Edit
	size := 0
	for _, m := range r.matches {
		if !slices.Contains(paths, m.Path) {
			continue
		}
		if size >= 30<<20 {
			result.Conflicts = append(result.Conflicts, m.Path+" (undo memory limit)")
			continue
		}
		edit, err := projects.Replace(root, m, r.find, r.replacement)
		if err != nil {
			result.Conflicts = append(result.Conflicts, m.Path)
			continue
		}
		result.Changed = append(result.Changed, m.Path)
		undo = append(undo, edit)
		size += len(edit.Data)
	}
	if len(undo) > 0 {
		result.Undo = s.rememberReview(projectReview{project: r.project, root: r.root, undo: undo})
	}
	for _, edit := range r.undo {
		if _, err := projects.WriteEdit(root, edit); err != nil {
			result.Conflicts = append(result.Conflicts, edit.Path)
			continue
		}
		result.Changed = append(result.Changed, edit.Path)
	}
	return result, nil
}

type NotebookVersions struct {
	Before string `json:"before"`
	After  string `json:"after"`
}

func (s *ProjectService) NotebookDiff(ctx context.Context, id, rel string, staged bool) (NotebookVersions, error) {
	var out NotebookVersions
	e, err := s.findEntry(id)
	if err != nil {
		return out, err
	}
	if !strings.HasSuffix(rel, ".py") || !projects.AllowedSource(rel, nil) {
		return out, errors.New("unsupported notebook path")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	read := func(ref string) (string, error) {
		cmd := exec.CommandContext(ctx, "git", "-c", "core.fsmonitor=false", "cat-file", "blob", ref+":./"+rel)
		cmd.Dir = e.Path
		pipe, err := cmd.StdoutPipe()
		if err != nil {
			return "", err
		}
		if err = cmd.Start(); err != nil {
			return "", err
		}
		b, err := io.ReadAll(io.LimitReader(pipe, (2<<20)+1))
		pipe.Close()
		if waitErr := cmd.Wait(); err != nil || waitErr != nil || !projects.AllowedSource(rel, b) {
			return "", errors.New("version unavailable")
		}
		return string(b), nil
	}
	if staged {
		out.Before, err = read("HEAD")
		if err == nil {
			out.After, err = read("")
		}
	} else {
		out.Before, err = read("")
		if err == nil {
			root, e := os.OpenRoot(e.Path)
			if e != nil {
				return out, e
			}
			defer root.Close()
			data, e := root.ReadFile(rel)
			if e != nil || !projects.AllowedSource(rel, data) {
				return out, errors.New("version unavailable")
			}
			out.After = string(data)
		}
	}
	return out, err
}

type PythonReport struct {
	Interpreter string         `json:"interpreter"`
	Version     string         `json:"version"`
	Engine      string         `json:"engine"`
	Diagnostic  string         `json:"diagnostic"`
	Line        int            `json:"line"`
	Symbols     []PythonSymbol `json:"symbols"`
	Completions []string       `json:"completions"`
}
type PythonSymbol struct {
	Name string `json:"name"`
	Line int    `json:"line"`
}

// Diagnostics run against the open buffer on stdin, in a private empty folder.
// Isolated mode excludes the project and PYTHONPATH from interpreter startup.
func (s *ProjectService) InspectPython(ctx context.Context, source string, line, column int) (PythonReport, error) {
	var report PythonReport
	py := checkPython()
	if py == "" {
		return report, errors.New("Python unavailable. Editing still works.")
	}
	if len(source) > 2<<20 {
		return report, errors.New("Python analysis is limited to 2 MiB")
	}
	dir, err := os.MkdirTemp("", "dbx-analysis-*")
	if err != nil {
		return report, err
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, py, "-I", "-B", "-c", pythonAnalysis)
	cmd.Dir = dir
	data, _ := json.Marshal([]any{source, line, column})
	cmd.Stdin = strings.NewReader(string(data))
	raw, err := cmd.Output()
	if err != nil || json.Unmarshal(raw, &report) != nil {
		return report, errors.New("local Python analysis unavailable")
	}
	report.Interpreter = py
	return report, nil
}

const pythonAnalysis = `
import ast, json, sys
src, line, column = json.load(sys.stdin)
out = {"version":sys.version.split()[0], "engine":"Python AST", "symbols":[], "completions":[]}
try:
    tree = ast.parse(src)
    for n in ast.walk(tree):
        if isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            out["symbols"].append({"name":n.name,"line":n.lineno})
        elif isinstance(n, ast.Name) and isinstance(n.ctx,ast.Store):
            out["symbols"].append({"name":n.id,"line":n.lineno})
        if len(out["symbols"]) >= 500:
            break
except SyntaxError as e:
    out.update(diagnostic=e.msg, line=e.lineno or 1)
try:
    import jedi
    jedi.settings.auto_import_modules = []
    script = jedi.Script(code=src, project=jedi.Project(".",load_unsafe_extensions=False))
    out["completions"] = [v.name for v in script.complete(line, column)][:100]
    out["engine"] = "Jedi " + jedi.__version__
except Exception:
    pass
print(json.dumps(out))
`
