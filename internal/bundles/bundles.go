// Package bundles wraps Databricks CLI Asset Bundle (DABs) commands
// (`databricks bundle validate | plan | deploy | run | destroy | summary`)
// with streaming output and structured plan/validation parsing.
package bundles

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

var planTextLineRe = regexp.MustCompile(`^\s*([+~!-]|create|update|delete|recreate)\s+(resources\.[a-zA-Z0-9_.-]+)(.*)$`)

// Options configures a single Databricks CLI bundle invocation.
type Options struct {
	RunID      string
	ProjectID  string
	ProjectDir string
	CLIPath    string
	ConfigFile string
	Profile    string
	Target     string
	Stage      string
	Vars       map[string]string
}

// StreamEvent is emitted as a bundle command executes.
type StreamEvent struct {
	RunID     string `json:"runId"`
	ProjectID string `json:"projectId"`
	Stage     string `json:"stage"`
	Action    string `json:"action"` // validate | plan | deploy | run | destroy
	Kind      string `json:"kind"`   // start | stdout | stderr | done | error
	Line      string `json:"line"`
	Timestamp int64  `json:"timestamp"`
}

// ValidationResult summarizes `databricks bundle validate`.
type ValidationResult struct {
	Target    string   `json:"target"`
	Profile   string   `json:"profile"`
	Valid     bool     `json:"valid"`
	Warnings  []string `json:"warnings"`
	Errors    []string `json:"errors"`
	RawOutput string   `json:"rawOutput"`
}

// PlanChange represents one planned resource change from `databricks bundle plan`.
type PlanChange struct {
	Action       string `json:"action"` // create | update | delete | recreate | skip | unknown
	ResourceType string `json:"resourceType"`
	ResourceKey  string `json:"resourceKey"`
	Name         string `json:"name"`
	Summary      string `json:"summary"`
}

// PlanResult summarizes `databricks bundle plan`.
type PlanResult struct {
	Target     string       `json:"target"`
	Profile    string       `json:"profile"`
	Valid      bool         `json:"valid"`
	HasChanges bool         `json:"hasChanges"`
	Changes    []PlanChange `json:"changes"`
	Summary    string       `json:"summary"`
	RawOutput  string       `json:"rawOutput"`
	Error      string       `json:"error,omitempty"`
}

// RunResult is returned by streaming bundle actions (deploy, run, destroy).
type RunResult struct {
	Action     string `json:"action"`
	Target     string `json:"target"`
	Profile    string `json:"profile"`
	Success    bool   `json:"success"`
	ExitCode   int    `json:"exitCode"`
	Cancelled  bool   `json:"cancelled"`
	Output     string `json:"output"`
	DurationMs int64  `json:"durationMs"`
	Error      string `json:"error,omitempty"`
}

func baseArgs(opts Options, subcmd string, extra ...string) []string {
	args := []string{"bundle", subcmd}
	if opts.Target != "" {
		args = append(args, "-t", opts.Target)
	}
	if opts.Profile != "" {
		args = append(args, "--profile", opts.Profile)
	}
	if len(opts.Vars) > 0 {
		keys := make([]string, 0, len(opts.Vars))
		for k := range opts.Vars {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if opts.Vars[k] != "" {
				args = append(args, "--var", fmt.Sprintf("%s=%s", k, opts.Vars[k]))
			}
		}
	}
	args = append(args, extra...)
	return args
}

func makeCmd(ctx context.Context, opts Options, args []string) (*exec.Cmd, error) {
	if strings.TrimSpace(opts.CLIPath) == "" {
		return nil, errors.New("Databricks CLI is not installed")
	}
	if strings.TrimSpace(opts.ProjectDir) == "" {
		return nil, errors.New("project directory is required")
	}
	cmd := exec.CommandContext(ctx, opts.CLIPath, args...)
	cmd.Dir = opts.ProjectDir
	env := os.Environ()
	if opts.ConfigFile != "" {
		env = append(env, "DATABRICKS_CONFIG_FILE="+opts.ConfigFile)
	}
	cmd.Env = env
	hideWindow(cmd)
	return cmd, nil
}

// Validate runs `databricks bundle validate` and parses warnings/errors.
func Validate(ctx context.Context, opts Options) ValidationResult {
	res := ValidationResult{
		Target:   opts.Target,
		Profile:  opts.Profile,
		Warnings: []string{},
		Errors:   []string{},
	}
	cmd, err := makeCmd(ctx, opts, baseArgs(opts, "validate"))
	if err != nil {
		res.Errors = append(res.Errors, err.Error())
		return res
	}
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	runErr := cmd.Run()
	raw := strings.TrimSpace(out.String())
	res.RawOutput = raw

	for _, line := range strings.Split(raw, "\n") {
		l := strings.TrimSpace(line)
		if l == "" {
			continue
		}
		lower := strings.ToLower(l)
		if strings.HasPrefix(lower, "warning:") || strings.Contains(lower, " warn ") {
			res.Warnings = append(res.Warnings, l)
		} else if strings.HasPrefix(lower, "error:") {
			res.Errors = append(res.Errors, l)
		}
	}
	if runErr != nil {
		if len(res.Errors) == 0 {
			if raw != "" {
				res.Errors = append(res.Errors, lastNonEmptyLine(raw))
			} else {
				res.Errors = append(res.Errors, runErr.Error())
			}
		}
		res.Valid = false
		return res
	}
	res.Valid = true
	return res
}

// Plan runs `databricks bundle plan -o json` (with text fallback) and parses
// planned resource additions, updates, and deletions.
func Plan(ctx context.Context, opts Options) PlanResult {
	res := PlanResult{
		Target:  opts.Target,
		Profile: opts.Profile,
		Changes: []PlanChange{},
	}
	cmd, err := makeCmd(ctx, opts, baseArgs(opts, "plan", "-o", "json"))
	if err != nil {
		res.Error = err.Error()
		return res
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	runErr := cmd.Run()

	rawOut := strings.TrimSpace(stdout.String())
	rawErr := strings.TrimSpace(stderr.String())
	combined := rawOut
	if rawErr != "" {
		if combined != "" {
			combined += "\n"
		}
		combined += rawErr
	}
	res.RawOutput = combined

	if runErr != nil {
		// Older CLI builds may reject `-o json`; retry plain text plan once.
		if strings.Contains(strings.ToLower(combined), "unknown flag") {
			return planText(ctx, opts)
		}
		res.Valid = false
		res.Error = firstErrorLine(rawErr, rawOut, runErr.Error())
		return res
	}

	res.Valid = true
	res.Changes = ParsePlanOutput(rawOut)
	res.HasChanges = len(res.Changes) > 0
	res.Summary = summarizeChanges(res.Changes)
	return res
}

func planText(ctx context.Context, opts Options) PlanResult {
	res := PlanResult{
		Target:  opts.Target,
		Profile: opts.Profile,
		Changes: []PlanChange{},
	}
	cmd, err := makeCmd(ctx, opts, baseArgs(opts, "plan"))
	if err != nil {
		res.Error = err.Error()
		return res
	}
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	runErr := cmd.Run()
	raw := strings.TrimSpace(out.String())
	res.RawOutput = raw
	if runErr != nil {
		res.Valid = false
		res.Error = firstErrorLine(raw, "", runErr.Error())
		return res
	}
	res.Valid = true
	res.Changes = ParsePlanOutput(raw)
	res.HasChanges = len(res.Changes) > 0
	res.Summary = summarizeChanges(res.Changes)
	return res
}

// ParsePlanOutput extracts PlanChanges from either Databricks CLI JSON plan
// output or human-readable CLI plan output.
func ParsePlanOutput(raw string) []PlanChange {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return []PlanChange{}
	}
	// Try JSON plan format (`{"plan": {"resources.jobs.my_job": {"action": "create", ...}}}`).
	if strings.HasPrefix(trimmed, "{") {
		var payload struct {
			Plan map[string]struct {
				Action  string         `json:"action"`
				Changes map[string]any `json:"changes"`
				NewState map[string]any `json:"new_state"`
				OldState map[string]any `json:"old_state"`
			} `json:"plan"`
		}
		if err := json.Unmarshal([]byte(trimmed), &payload); err == nil && payload.Plan != nil {
			keys := make([]string, 0, len(payload.Plan))
			for k := range payload.Plan {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			var out []PlanChange
			for _, k := range keys {
				entry := payload.Plan[k]
				act := normalizePlanAction(entry.Action)
				if act == "skip" {
					continue
				}
				rType, rKey := splitResourceAddr(k)
				name := rKey
				if entry.NewState != nil {
					if v, ok := entry.NewState["value"].(map[string]any); ok {
						if n, ok := v["name"].(string); ok && n != "" {
							name = n
						}
					} else if n, ok := entry.NewState["name"].(string); ok && n != "" {
						name = n
					}
				}
				summary := fmt.Sprintf("%s %s.%s", act, rType, rKey)
				if len(entry.Changes) > 0 {
					fields := make([]string, 0, len(entry.Changes))
					for f := range entry.Changes {
						fields = append(fields, f)
					}
					sort.Strings(fields)
					summary = fmt.Sprintf("%s (%s)", act, strings.Join(fields, ", "))
				}
				out = append(out, PlanChange{
					Action:       act,
					ResourceType: rType,
					ResourceKey:  rKey,
					Name:         name,
					Summary:      summary,
				})
			}
			if out == nil {
				return []PlanChange{}
			}
			return out
		}
	}

	// Fallback: parse text lines like `+ resources.jobs.my_job` or `~ resources.pipelines.etl`
	var out []PlanChange
	for _, line := range strings.Split(trimmed, "\n") {
		m := planTextLineRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		act := normalizePlanAction(m[1])
		rType, rKey := splitResourceAddr(m[2])
		out = append(out, PlanChange{
			Action:       act,
			ResourceType: rType,
			ResourceKey:  rKey,
			Name:         rKey,
			Summary:      strings.TrimSpace(m[0]),
		})
	}
	if out == nil {
		return []PlanChange{}
	}
	return out
}

func normalizePlanAction(a string) string {
	switch strings.ToLower(strings.TrimSpace(a)) {
	case "+", "create", "add":
		return "create"
	case "~", "update", "modify", "change":
		return "update"
	case "-", "delete", "destroy", "remove":
		return "delete"
	case "!", "recreate", "replace":
		return "recreate"
	case "skip", "unchanged", "noop", "none", "":
		return "skip"
	default:
		return "unknown"
	}
}

func splitResourceAddr(addr string) (string, string) {
	parts := strings.Split(addr, ".")
	if len(parts) >= 3 && parts[0] == "resources" {
		return parts[1], strings.Join(parts[2:], ".")
	}
	if len(parts) == 2 {
		return parts[0], parts[1]
	}
	return "resource", addr
}

func summarizeChanges(changes []PlanChange) string {
	if len(changes) == 0 {
		return "No infrastructure changes detected."
	}
	var c, u, d, r int
	for _, ch := range changes {
		switch ch.Action {
		case "create":
			c++
		case "update":
			u++
		case "delete":
			d++
		case "recreate":
			r++
		}
	}
	var parts []string
	if c > 0 {
		parts = append(parts, fmt.Sprintf("%d to create", c))
	}
	if u > 0 {
		parts = append(parts, fmt.Sprintf("%d to update", u))
	}
	if r > 0 {
		parts = append(parts, fmt.Sprintf("%d to recreate", r))
	}
	if d > 0 {
		parts = append(parts, fmt.Sprintf("%d to delete", d))
	}
	if len(parts) == 0 {
		return fmt.Sprintf("%d planned change(s).", len(changes))
	}
	return "Plan: " + strings.Join(parts, ", ") + "."
}

// Deploy runs `databricks bundle deploy` and streams output line by line.
func Deploy(ctx context.Context, opts Options, emit func(StreamEvent)) RunResult {
	return runStreaming(ctx, opts, "deploy", baseArgs(opts, "deploy"), emit)
}

// RunResource runs `databricks bundle run <resourceKey>` and streams output.
func RunResource(ctx context.Context, opts Options, resourceKey string, emit func(StreamEvent)) RunResult {
	if strings.TrimSpace(resourceKey) == "" {
		return RunResult{Action: "run", Target: opts.Target, Profile: opts.Profile, Error: "resource key is required"}
	}
	return runStreaming(ctx, opts, "run", baseArgs(opts, "run", strings.TrimSpace(resourceKey)), emit)
}

// Destroy runs `databricks bundle destroy --auto-approve` and streams output.
func Destroy(ctx context.Context, opts Options, emit func(StreamEvent)) RunResult {
	return runStreaming(ctx, opts, "destroy", baseArgs(opts, "destroy", "--auto-approve"), emit)
}

func runStreaming(ctx context.Context, opts Options, action string, args []string, emit func(StreamEvent)) RunResult {
	start := time.Now()
	res := RunResult{
		Action:  action,
		Target:  opts.Target,
		Profile: opts.Profile,
	}
	send := func(kind, line string) {
		if emit != nil {
			emit(StreamEvent{
				RunID:     opts.RunID,
				ProjectID: opts.ProjectID,
				Stage:     opts.Stage,
				Action:    action,
				Kind:      kind,
				Line:      line,
				Timestamp: time.Now().UnixMilli(),
			})
		}
	}

	cmd, err := makeCmd(ctx, opts, args)
	if err != nil {
		res.Error = err.Error()
		send("error", err.Error())
		return res
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		res.Error = err.Error()
		send("error", err.Error())
		return res
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		res.Error = err.Error()
		send("error", err.Error())
		return res
	}

	send("start", fmt.Sprintf("databricks %s", strings.Join(args, " ")))
	if err := cmd.Start(); err != nil {
		res.Error = err.Error()
		send("error", err.Error())
		return res
	}

	var mu sync.Mutex
	var full strings.Builder
	readPipe := func(r io.Reader, kind string) {
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			line := sc.Text()
			mu.Lock()
			full.WriteString(line)
			full.WriteByte('\n')
			mu.Unlock()
			send(kind, line)
		}
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); readPipe(stdout, "stdout") }()
	go func() { defer wg.Done(); readPipe(stderr, "stderr") }()
	wg.Wait()

	waitErr := cmd.Wait()
	res.DurationMs = time.Since(start).Milliseconds()
	res.Output = strings.TrimSpace(full.String())

	if ctx.Err() != nil {
		res.Cancelled = true
		res.Error = "cancelled"
		send("done", "Cancelled")
		return res
	}
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			res.ExitCode = exitErr.ExitCode()
		} else {
			res.ExitCode = 1
		}
		res.Error = firstErrorLine(res.Output, "", waitErr.Error())
		send("error", res.Error)
		return res
	}
	res.Success = true
	send("done", fmt.Sprintf("%s completed in %dms", action, res.DurationMs))
	return res
}

func lastNonEmptyLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if l := strings.TrimSpace(lines[i]); l != "" {
			return l
		}
	}
	return ""
}

func firstErrorLine(primary, secondary, fallback string) string {
	for _, block := range []string{primary, secondary} {
		for _, line := range strings.Split(block, "\n") {
			l := strings.TrimSpace(line)
			if strings.HasPrefix(strings.ToLower(l), "error:") {
				return l
			}
		}
	}
	if l := lastNonEmptyLine(primary); l != "" {
		return l
	}
	if l := lastNonEmptyLine(secondary); l != "" {
		return l
	}
	return fallback
}
