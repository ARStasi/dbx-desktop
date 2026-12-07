// Package geniecli finds the Databricks Genie Code CLI and runs streaming
// non-interactive turns (`genie exec --json` and `genie exec resume --json`).
package geniecli

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"dbx-desktop/internal/dbcli"
)

// Info describes the Genie Code CLI installation and its prerequisites on this machine.
type Info struct {
	Found   bool   `json:"found"`
	Path    string `json:"path"`
	Version string `json:"version"`
	// DatabricksCLIReady is true when the Databricks CLI is installed at v1.0.0 or newer,
	// which Genie Code CLI requires for auth and `databricks genie` commands.
	DatabricksCLIReady   bool                `json:"databricksCliReady"`
	DatabricksCLIVersion string              `json:"databricksCliVersion"`
	// Configured is true when Genie's local config.toml exists, indicating
	// first-time interactive onboarding (`genie`) has been completed.
	Configured  bool                `json:"configured"`
	InstallHelp []dbcli.InstallStep `json:"installHelp"`
}

// DoctorSummary is a compact view of `genie doctor --json`.
type DoctorSummary struct {
	OverallStatus string        `json:"overallStatus"`
	Version       string        `json:"version"`
	Checks        []DoctorCheck `json:"checks"`
}

// DoctorCheck is one check row from `genie doctor --json`.
type DoctorCheck struct {
	ID          string `json:"id"`
	Category    string `json:"category"`
	Status      string `json:"status"`
	Summary     string `json:"summary"`
	Remediation string `json:"remediation,omitempty"`
}

var versionRe = regexp.MustCompile(`v?(\d+)\.(\d+)\.(\d+)`)

// Detect looks for the Genie Code CLI on PATH and in the official installer
// locations for the current OS.
func Detect(ctx context.Context, db dbcli.Info) Info {
	info := Info{
		InstallHelp:          installHelp(),
		DatabricksCLIReady:   db.Found && !db.Legacy && versionAtLeast(db.Version, 1, 0, 0),
		DatabricksCLIVersion: db.Version,
	}
	p := find()
	if p == "" {
		return info
	}
	info.Found = true
	info.Path = p
	info.Configured = isConfigured()

	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, p, "--version")
	hideWindow(cmd)
	out, _ := cmd.CombinedOutput()
	if m := versionRe.FindStringSubmatch(string(out)); m != nil {
		info.Version = m[1] + "." + m[2] + "." + m[3]
	}
	return info
}

// Doctor runs `genie doctor --json` and parses the check summary.
func Doctor(ctx context.Context, cliPath, databricksCLIPath, configFile, profile string) (DoctorSummary, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, cliPath, "doctor", "--json")
	cmd.Env = BuildEnv(os.Environ(), cliPath, databricksCLIPath, configFile, profile)
	hideWindow(cmd)
	out, err := cmd.Output()
	// `genie doctor --json` may exit non-zero when overallStatus is "fail" while
	// still printing valid JSON to stdout.
	if len(out) == 0 && err != nil {
		return DoctorSummary{}, err
	}
	var raw struct {
		OverallStatus string `json:"overallStatus"`
		GenieVersion  string `json:"genieVersion"`
		Checks        map[string]struct {
			ID          string `json:"id"`
			Category    string `json:"category"`
			Status      string `json:"status"`
			Summary     string `json:"summary"`
			Remediation any    `json:"remediation"`
		} `json:"checks"`
	}
	if jerr := json.Unmarshal(out, &raw); jerr != nil {
		if err != nil {
			return DoctorSummary{}, err
		}
		return DoctorSummary{}, jerr
	}
	res := DoctorSummary{
		OverallStatus: raw.OverallStatus,
		Version:       raw.GenieVersion,
		Checks:        make([]DoctorCheck, 0, len(raw.Checks)),
	}
	for id, c := range raw.Checks {
		checkID := c.ID
		if checkID == "" {
			checkID = id
		}
		rem := ""
		if s, ok := c.Remediation.(string); ok {
			rem = s
		}
		res.Checks = append(res.Checks, DoctorCheck{
			ID:          checkID,
			Category:    c.Category,
			Status:      c.Status,
			Summary:     c.Summary,
			Remediation: rem,
		})
	}
	return res, nil
}

func versionAtLeast(v string, wantMajor, wantMinor, wantPatch int) bool {
	m := versionRe.FindStringSubmatch(v)
	if m == nil {
		return false
	}
	maj, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	pat, _ := strconv.Atoi(m[3])
	if maj != wantMajor {
		return maj > wantMajor
	}
	if min != wantMinor {
		return min > wantMinor
	}
	return pat >= wantPatch
}

func find() string {
	if p := strings.TrimSpace(os.Getenv("GENIE_CLI_PATH")); p != "" {
		if isFile(p) {
			return p
		}
	}
	if p, err := exec.LookPath("genie"); err == nil {
		return p
	}
	for _, p := range candidates() {
		if isFile(p) {
			return p
		}
	}
	return ""
}

func isFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func isConfigured() bool {
	home, _ := os.UserHomeDir()
	genieHome := os.Getenv("GENIE_HOME")
	if genieHome == "" {
		genieHome = filepath.Join(home, ".genie")
	}
	st, err := os.Stat(filepath.Join(genieHome, "config.toml"))
	return err == nil && !st.IsDir() && st.Size() > 0
}

func candidates() []string {
	home, _ := os.UserHomeDir()
	genieHome := os.Getenv("GENIE_HOME")
	if genieHome == "" {
		genieHome = filepath.Join(home, ".genie")
	}
	installDir := os.Getenv("GENIE_INSTALL_DIR")

	if runtime.GOOS == "windows" {
		local := os.Getenv("LOCALAPPDATA")
		var out []string
		if installDir != "" {
			out = append(out,
				filepath.Join(installDir, "genie.exe"),
				filepath.Join(installDir, "genie.cmd"),
			)
		}
		out = append(out,
			filepath.Join(local, "Programs", "Genie", "bin", "genie.exe"),
			filepath.Join(local, "Programs", "Genie", "bin", "genie.cmd"),
			filepath.Join(genieHome, "packages", "standalone", "current", "bin", "genie.exe"),
		)
		return out
	}

	var out []string
	if installDir != "" {
		out = append(out, filepath.Join(installDir, "genie"))
	}
	out = append(out,
		filepath.Join(home, ".local", "bin", "genie"),
		filepath.Join(genieHome, "packages", "standalone", "current", "bin", "genie"),
		"/opt/homebrew/bin/genie",
		"/usr/local/bin/genie",
		filepath.Join(home, "bin", "genie"),
	)
	return out
}

func installHelp() []dbcli.InstallStep {
	if runtime.GOOS == "windows" {
		return []dbcli.InstallStep{
			{
				Label:   "PowerShell",
				Command: `powershell -ExecutionPolicy Bypass -c "irm https://github.com/databricks/genie-code-cli/releases/latest/download/install.ps1 | iex"`,
			},
		}
	}
	return []dbcli.InstallStep{
		{
			Label:   "Shell",
			Command: "curl -fsSL https://github.com/databricks/genie-code-cli/releases/latest/download/install.sh | bash",
		},
	}
}
