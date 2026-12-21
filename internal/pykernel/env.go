package pykernel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// DefaultVersion is the managed serverless environment version used by the app.
// Kept as a numbered directory (serverless-v4) so existing setups on disk are
// reused without re-downloading.
const DefaultVersion = 4

// Serverless runtime requirements from Databricks' compatibility table.
const (
	defaultConnectSpec = "databricks-connect>=17.3,<17.4"
	defaultPythonMinor = "3.12"
)

// MissingToolError means neither uv nor a compatible system Python is installed
// to create the local serverless runtime.
type MissingToolError struct {
	Python      string
	InstallHelp []string
}

func (e *MissingToolError) Error() string {
	return fmt.Sprintf("Serverless compute needs uv (or Python %s) installed on this computer.", e.Python)
}

// Detail returns human-readable installation commands for the current OS.
func (e *MissingToolError) Detail() string {
	var b strings.Builder
	b.WriteString("Install uv with one of these commands, then run the cell again:\n")
	for _, cmd := range e.InstallHelp {
		b.WriteString("  ")
		b.WriteString(cmd)
		b.WriteByte('\n')
	}
	return strings.TrimRight(b.String(), "\n")
}

// Env is the managed local Python environment for serverless compute.
type Env struct {
	Dir string `json:"dir"`
	// Ready is true once the environment has been set up.
	Ready bool `json:"ready"`
	// Python and Connect are the installed versions, when Ready.
	Python  string `json:"python"`
	Connect string `json:"connect"`
	// UV is the uv executable when available, or "".
	UV string `json:"uv"`
}

type marker struct {
	Spec    string `json:"spec"`
	Python  string `json:"python"`
	Connect string `json:"connect"`
}

// EnvDir is where the managed serverless environment lives under root.
func EnvDir(root string) string {
	return filepath.Join(root, fmt.Sprintf("serverless-v%d", DefaultVersion))
}

// PythonPath is the interpreter inside an environment folder.
func PythonPath(dir string) string {
	if runtime.GOOS == "windows" {
		return filepath.Join(dir, "Scripts", "python.exe")
	}
	return filepath.Join(dir, "bin", "python")
}

func markerPath(dir string) string { return filepath.Join(dir, "dbx-desktop.json") }

// Status describes the managed serverless environment under root.
func Status(root string) Env {
	dir := EnvDir(root)
	e := Env{Dir: dir, UV: FindUV()}
	b, err := os.ReadFile(markerPath(dir))
	if err != nil {
		return e
	}
	var m marker
	if json.Unmarshal(b, &m) != nil || m.Spec != defaultConnectSpec {
		return e
	}
	if _, err := os.Stat(PythonPath(dir)); err != nil {
		return e
	}
	e.Ready, e.Python, e.Connect = true, m.Python, m.Connect
	return e
}

var (
	uvPathMu     sync.RWMutex
	cachedUVPath string
)

// FindUV returns the uv executable, or "" when it is not installed.
func FindUV() string {
	uvPathMu.RLock()
	cached := cachedUVPath
	uvPathMu.RUnlock()
	if cached != "" {
		if st, err := os.Stat(cached); err == nil && !st.IsDir() {
			return cached
		}
	}
	if p, err := exec.LookPath("uv"); err == nil {
		uvPathMu.Lock()
		cachedUVPath = p
		uvPathMu.Unlock()
		return p
	}
	home, _ := os.UserHomeDir()
	name := "uv"
	if runtime.GOOS == "windows" {
		name = "uv.exe"
	}
	for _, dir := range []string{
		filepath.Join(home, ".local", "bin"),
		filepath.Join(home, ".cargo", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
	} {
		p := filepath.Join(dir, name)
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			uvPathMu.Lock()
			cachedUVPath = p
			uvPathMu.Unlock()
			return p
		}
	}
	return ""
}

type pythonCmd struct {
	exe  string
	args []string
}

// findSystemPython locates an installed Python matching minor (e.g. "3.12")
// that includes the standard venv module, as a fallback when uv is not installed.
func findSystemPython(minor string) (pythonCmd, bool) {
	var candidates []pythonCmd
	if runtime.GOOS == "windows" {
		candidates = append(candidates,
			pythonCmd{exe: "py", args: []string{"-" + minor}},
			pythonCmd{exe: "python" + minor},
			pythonCmd{exe: "python"},
			pythonCmd{exe: "python3"},
		)
	} else {
		candidates = append(candidates,
			pythonCmd{exe: "python" + minor},
			pythonCmd{exe: "python3"},
			pythonCmd{exe: "python"},
			pythonCmd{exe: "/opt/homebrew/bin/python" + minor},
			pythonCmd{exe: "/usr/local/bin/python" + minor},
			pythonCmd{exe: "/Library/Frameworks/Python.framework/Versions/" + minor + "/bin/python" + minor},
		)
	}
	seen := map[string]bool{}
	for _, c := range candidates {
		exe := c.exe
		if !filepath.IsAbs(exe) {
			p, err := exec.LookPath(exe)
			if err != nil {
				continue
			}
			exe = p
		} else if st, err := os.Stat(exe); err != nil || st.IsDir() {
			continue
		}
		key := exe + "\x00" + strings.Join(c.args, "\x00")
		if seen[key] {
			continue
		}
		seen[key] = true
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		args := append(append([]string(nil), c.args...), "-c", "import sys, venv; print(f'{sys.version_info.major}.{sys.version_info.minor}')")
		cmd := exec.CommandContext(ctx, exe, args...)
		hideWindow(cmd)
		out, err := cmd.Output()
		cancel()
		if err == nil && strings.TrimSpace(string(out)) == minor {
			return pythonCmd{exe: exe, args: c.args}, true
		}
	}
	return pythonCmd{}, false
}

func installHelp() []string {
	if runtime.GOOS == "windows" {
		return []string{
			"winget install --id=astral-sh.uv -e",
			`powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`,
		}
	}
	return []string{"brew install uv", "curl -LsSf https://astral.sh/uv/install.sh | sh"}
}

// SetUp creates the managed serverless environment under root: a virtual
// environment on the matching Python, with databricks-connect and matplotlib.
// It uses uv when available (downloading Python automatically if needed), and
// falls back to a compatible system Python otherwise.
func SetUp(ctx context.Context, root string) (Env, error) {
	dir := EnvDir(root)
	_ = os.Remove(markerPath(dir))
	if err := os.MkdirAll(root, 0o755); err != nil {
		return Status(root), err
	}
	py := PythonPath(dir)
	if uv := FindUV(); uv != "" {
		if _, err := runTool(ctx, uv, []string{"UV_NO_PROGRESS=1"}, "venv", "--python", defaultPythonMinor, "--allow-existing", dir); err != nil {
			return Status(root), err
		}
		if _, err := runTool(ctx, uv, []string{"UV_NO_PROGRESS=1"}, "pip", "install", "--python", py, defaultConnectSpec, "matplotlib"); err != nil {
			return Status(root), err
		}
	} else if sysPy, ok := findSystemPython(defaultPythonMinor); ok {
		venvArgs := append(append([]string(nil), sysPy.args...), "-m", "venv", dir)
		if _, err := runTool(ctx, sysPy.exe, nil, venvArgs...); err != nil {
			return Status(root), err
		}
		if _, err := runTool(ctx, py, nil, "-m", "pip", "install", "--disable-pip-version-check", defaultConnectSpec, "matplotlib"); err != nil {
			return Status(root), err
		}
	} else {
		return Status(root), &MissingToolError{Python: defaultPythonMinor, InstallHelp: installHelp()}
	}

	probe := exec.CommandContext(ctx, py, "-c",
		"import sys, importlib.metadata as m; print(sys.version.split()[0]); print(m.version('databricks-connect'))")
	hideWindow(probe)
	out, err := probe.Output()
	if err != nil {
		if ctx.Err() != nil {
			return Status(root), ctx.Err()
		}
		return Status(root), fmt.Errorf("the new environment does not work: %w", err)
	}
	lines := strings.Fields(string(out))
	m := marker{Spec: defaultConnectSpec}
	if len(lines) >= 2 {
		m.Python, m.Connect = lines[0], lines[1]
	}
	b, _ := json.Marshal(m)
	if err := os.WriteFile(markerPath(dir), b, 0o644); err != nil {
		return Status(root), err
	}
	return Status(root), nil
}

// PipInstall installs packages into the managed serverless environment. args are
// what follows "%pip install" in a cell.
func PipInstall(ctx context.Context, root string, args []string) (string, error) {
	e := Status(root)
	if !e.Ready {
		return "", errors.New("serverless compute is not ready yet")
	}
	if len(args) == 0 {
		return "", errors.New("name the packages to install, as in %pip install faker")
	}
	for _, a := range args {
		if strings.HasPrefix(a, "-") && a != "-U" && a != "--upgrade" && a != "-q" && a != "--quiet" {
			return "", fmt.Errorf("%s is not supported here; only package names, -U and -q are", a)
		}
	}
	py := PythonPath(e.Dir)
	if e.UV != "" {
		full := []string{"pip", "install", "--python", py}
		for _, a := range args {
			if a != "-q" && a != "--quiet" {
				full = append(full, a)
			}
		}
		return runTool(ctx, e.UV, []string{"UV_NO_PROGRESS=1"}, full...)
	}
	full := append([]string{"-m", "pip", "install", "--disable-pip-version-check"}, args...)
	return runTool(ctx, py, nil, full...)
}

func runTool(ctx context.Context, exe string, extraEnv []string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Env = append(os.Environ(), extraEnv...)
	hideWindow(cmd)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		msg := strings.TrimSpace(out.String())
		if len(msg) > 2000 {
			msg = "…" + msg[len(msg)-2000:]
		}
		if msg == "" {
			msg = err.Error()
		}
		label := filepath.Base(exe)
		if len(args) > 0 {
			label = label + " " + args[0]
		}
		return msg, fmt.Errorf("%s failed: %s", label, msg)
	}
	return out.String(), nil
}
