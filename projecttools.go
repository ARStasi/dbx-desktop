package main

import (
	"bufio"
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
	"sync"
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
		var beforeErr, afterErr error
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			out.Before, beforeErr = read("HEAD")
		}()
		go func() {
			defer wg.Done()
			out.After, afterErr = read("")
		}()
		wg.Wait()
		if beforeErr != nil {
			err = beforeErr
		} else {
			err = afterErr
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

// pyAnalysisWorker keeps a single lazily-started isolated Python (-I -B) worker
// alive so InspectPython avoids cold-starting Python and importing jedi on
// every editor diagnostic/completion request.
type pyAnalysisWorker struct {
	mu      sync.Mutex
	py      string
	dir     string
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	stdout  *bufio.Reader
	idleTmr *time.Timer
}

var sharedPyWorker pyAnalysisWorker

func (w *pyAnalysisWorker) stopLocked() {
	if w.idleTmr != nil {
		w.idleTmr.Stop()
		w.idleTmr = nil
	}
	if w.stdin != nil {
		_ = w.stdin.Close()
		w.stdin = nil
	}
	if w.cmd != nil {
		if w.cmd.Process != nil {
			_ = w.cmd.Process.Kill()
		}
		_ = w.cmd.Wait()
		w.cmd = nil
	}
	w.stdout = nil
	if w.dir != "" {
		_ = os.RemoveAll(w.dir)
		w.dir = ""
	}
	w.py = ""
}

func (w *pyAnalysisWorker) ensureLocked(py string) error {
	if w.cmd != nil && w.py == py {
		return nil
	}
	w.stopLocked()
	dir, err := os.MkdirTemp("", "dbx-analysis-*")
	if err != nil {
		return err
	}
	cmd := exec.Command(py, "-I", "-B", "-u", "-c", pythonAnalysisLoop)
	cmd.Dir = dir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		_ = os.RemoveAll(dir)
		return err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = os.RemoveAll(dir)
		return err
	}
	w.py = py
	w.dir = dir
	w.cmd = cmd
	w.stdin = stdin
	w.stdout = bufio.NewReaderSize(stdout, 64<<10)
	return nil
}

func (w *pyAnalysisWorker) resetIdleLocked() {
	if w.idleTmr != nil {
		w.idleTmr.Stop()
	}
	w.idleTmr = time.AfterFunc(2*time.Minute, func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		w.stopLocked()
	})
}

func (w *pyAnalysisWorker) inspect(ctx context.Context, py, source string, line, column int) (PythonReport, error) {
	var report PythonReport
	payload, err := json.Marshal([]any{source, line, column})
	if err != nil {
		return report, err
	}
	payload = append(payload, '\n')

	w.mu.Lock()
	defer w.mu.Unlock()

	if err := w.ensureLocked(py); err != nil {
		return report, err
	}

	type readRes struct {
		line []byte
		err  error
	}
	resCh := make(chan readRes, 1)
	go func(stdin io.Writer, stdout *bufio.Reader) {
		if _, err := stdin.Write(payload); err != nil {
			resCh <- readRes{err: err}
			return
		}
		b, err := stdout.ReadBytes('\n')
		resCh <- readRes{line: b, err: err}
	}(w.stdin, w.stdout)

	select {
	case <-ctx.Done():
		w.stopLocked()
		return report, ctx.Err()
	case res := <-resCh:
		if res.err != nil || json.Unmarshal(res.line, &report) != nil {
			w.stopLocked()
			return report, errors.New("local Python analysis unavailable")
		}
		w.resetIdleLocked()
		report.Interpreter = py
		return report, nil
	}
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
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if r, err := sharedPyWorker.inspect(ctx, py, source, line, column); err == nil {
		return r, nil
	} else if ctx.Err() != nil {
		return report, errors.New("local Python analysis unavailable")
	}
	// Retry once on a fresh worker in case the cached process exited unexpectedly.
	if r, err := sharedPyWorker.inspect(ctx, py, source, line, column); err == nil {
		return r, nil
	}
	return report, errors.New("local Python analysis unavailable")
}

const pythonAnalysisLoop = `
import ast, json, sys
try:
    import jedi
    jedi.settings.auto_import_modules = []
    _jedi_proj = jedi.Project(".", load_unsafe_extensions=False)
    _jedi_ver = "Jedi " + jedi.__version__
except Exception:
    jedi = None
    _jedi_proj = None
    _jedi_ver = ""
_py_ver = sys.version.split()[0]
for raw in sys.stdin:
    if not raw.strip():
        continue
    src, line, column = json.loads(raw)
    out = {"version": _py_ver, "engine": "Python AST", "symbols": [], "completions": []}
    try:
        tree = ast.parse(src)
        for n in ast.walk(tree):
            if isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                out["symbols"].append({"name": n.name, "line": n.lineno})
            elif isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store):
                out["symbols"].append({"name": n.id, "line": n.lineno})
            if len(out["symbols"]) >= 500:
                break
    except SyntaxError as e:
        out.update(diagnostic=e.msg, line=e.lineno or 1)
    if jedi is not None:
        try:
            script = jedi.Script(code=src, project=_jedi_proj)
            out["completions"] = [v.name for v in script.complete(line, column)][:100]
            out["engine"] = _jedi_ver
        except Exception:
            pass
    sys.stdout.write(json.dumps(out) + "\n")
    sys.stdout.flush()
`
