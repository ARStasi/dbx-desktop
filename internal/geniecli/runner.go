package geniecli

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
	"path/filepath"
	"strings"
)

const (
	// ModeAsk runs Genie in a read-only sandbox; the user applies suggested code blocks explicitly.
	ModeAsk = "ask"
	// ModeEdit runs Genie in a workspace-write sandbox so it can directly edit the active file.
	ModeEdit = "edit"
)

// FileChange is a single file modification reported by Genie.
type FileChange struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
}

// StreamEvent is a normalized live event emitted while a Genie turn runs.
type StreamEvent struct {
	RunID        string       `json:"runId"`
	Kind         string       `json:"kind"` // thread | message | reasoning | tool | file_change | turn_done | error | done
	ThreadID     string       `json:"threadId,omitempty"`
	ItemID       string       `json:"itemId,omitempty"`
	Text         string       `json:"text,omitempty"`
	Status       string       `json:"status,omitempty"` // started | updated | completed | failed | cancelled
	Command      string       `json:"command,omitempty"`
	Output       string       `json:"output,omitempty"`
	ExitCode     *int         `json:"exitCode,omitempty"`
	Files        []FileChange `json:"files,omitempty"`
	InputTokens  int          `json:"inputTokens,omitempty"`
	OutputTokens int          `json:"outputTokens,omitempty"`
	Error        string       `json:"error,omitempty"`
}

// RunOptions configures one non-interactive Genie Code CLI turn.
type RunOptions struct {
	RunID             string
	CLIPath           string
	DatabricksCLIPath string
	ConfigFile        string
	Profile           string
	WorkDir           string
	AddDirs           []string
	ThreadID          string
	Mode              string // ModeAsk or ModeEdit
	Prompt            string
}

// RunResult summarizes a completed Genie turn.
type RunResult struct {
	ThreadID     string       `json:"threadId"`
	FinalMessage string       `json:"finalMessage"`
	FilesChanged []FileChange `json:"filesChanged"`
	InputTokens  int          `json:"inputTokens"`
	OutputTokens int          `json:"outputTokens"`
	Cancelled    bool         `json:"cancelled"`
	Error        string       `json:"error,omitempty"`
}

// PromptContext captures the active desktop editor context attached to a Genie turn.
type PromptContext struct {
	Surface       string // "sql" | "notebook"
	Profile       string
	Host          string
	IsProd        bool
	Mode          string // ModeAsk | ModeEdit
	FilePath      string
	FileName      string
	WarehouseName string
	ComputeName   string
	Selection     string
	ActiveContent string
	CellIndex     int // 1-based when > 0
	CellLanguage  string
	CellSource    string
	LastError     string
	Prompt        string
	IsFollowUp    bool
}

// BuildPrompt wraps the user's request with concise, structured Databricks desktop
// context so Genie knows the active file, workspace, compute, selection, and error.
func BuildPrompt(c PromptContext) string {
	var b strings.Builder
	b.WriteString("<desktop_context>\n")
	if c.Surface == "notebook" {
		b.WriteString("Surface: Databricks Notebook (.py in Databricks source format)\n")
	} else {
		b.WriteString("Surface: Databricks SQL Scratchpad (.sql)\n")
	}
	if c.Profile != "" {
		b.WriteString("Workspace profile: " + c.Profile)
		if c.Host != "" {
			b.WriteString(" (" + c.Host + ")")
		}
		if c.IsProd {
			b.WriteString(" [PRODUCTION]")
		}
		b.WriteString("\n")
	}
	if c.FilePath != "" {
		b.WriteString("Active file: " + c.FilePath + "\n")
	} else if c.FileName != "" {
		b.WriteString("Active file: " + c.FileName + "\n")
	}
	if c.WarehouseName != "" {
		b.WriteString("Selected SQL warehouse: " + c.WarehouseName + "\n")
	}
	if c.ComputeName != "" {
		b.WriteString("Selected notebook compute: " + c.ComputeName + "\n")
	}

	if !c.IsFollowUp {
		if c.Surface == "notebook" {
			b.WriteString("Notebook format rules:\n")
			b.WriteString("- File starts with `# Databricks notebook source`.\n")
			b.WriteString("- Separate cells with `# COMMAND ----------`.\n")
			b.WriteString("- SQL cells start with `# MAGIC %sql` and prefix each SQL line with `# MAGIC `.\n")
			b.WriteString("- Markdown cells start with `# MAGIC %md` and prefix each line with `# MAGIC `.\n")
			b.WriteString("- Only Python, %sql, %md, and %pip (on serverless) cells are supported.\n")
		}
		if c.Mode == ModeEdit {
			b.WriteString("Mode: Edit (workspace-write). You may directly update the active file on disk when the user asks to write, refactor, or fix code. Keep changes focused and summarize what you changed concisely.\n")
		} else {
			b.WriteString("Mode: Ask (read-only). Do not modify files on disk. Provide clear explanations and ready-to-apply fenced code blocks (```sql, ```python, or ```markdown).\n")
		}
		if c.IsProd {
			b.WriteString("Safety: This is a PRODUCTION workspace. Avoid running destructive or data-modifying statements against Databricks.\n")
		}
	}

	if c.Selection != "" {
		b.WriteString("\nSelected text:\n```\n")
		b.WriteString(truncate(c.Selection, 12000))
		b.WriteString("\n```\n")
	}
	if c.Surface == "notebook" && c.CellIndex > 0 {
		fmt.Fprintf(&b, "\nFocused cell: #%d (%s)\n```\n%s\n```\n", c.CellIndex, c.CellLanguage, truncate(c.CellSource, 12000))
	}
	if c.LastError != "" {
		b.WriteString("\nMost recent execution error:\n```\n")
		b.WriteString(truncate(c.LastError, 6000))
		b.WriteString("\n```\n")
	}
	// In Ask mode (or if no file exists on disk), include the current document buffer
	// so Genie always sees the exact editor content.
	if c.ActiveContent != "" && (!c.IsFollowUp || c.Mode == ModeAsk) {
		lang := "sql"
		if c.Surface == "notebook" {
			lang = "python"
		}
		b.WriteString("\nCurrent file contents:\n```" + lang + "\n")
		b.WriteString(truncate(c.ActiveContent, 24000))
		b.WriteString("\n```\n")
	}
	b.WriteString("</desktop_context>\n\n")
	b.WriteString(strings.TrimSpace(c.Prompt))
	return b.String()
}

func truncate(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	return s[:max] + "\n... (truncated)"
}

// BuildArgs builds the CLI argument vector for `genie exec` or `genie exec resume`.
func BuildArgs(opts RunOptions) []string {
	sandbox := "read-only"
	if opts.Mode == ModeEdit {
		sandbox = "workspace-write"
	}

	args := []string{"exec", "-s", sandbox}
	if opts.WorkDir != "" {
		args = append(args, "-C", opts.WorkDir)
	}
	for _, d := range opts.AddDirs {
		if d != "" {
			args = append(args, "--add-dir", d)
		}
	}

	if opts.ThreadID != "" {
		args = append(args, "resume", "--json", "--skip-git-repo-check", opts.ThreadID, "-")
		return args
	}

	args = append(args, "--json", "--skip-git-repo-check", "-")
	return args
}

// BuildEnv returns a process environment configured for the selected Databricks
// profile and config file, with the detected CLI binaries prepended to PATH.
func BuildEnv(base []string, geniePath, databricksCLIPath, configFile, profile string) []string {
	var extraPaths []string
	if databricksCLIPath != "" {
		extraPaths = append(extraPaths, filepath.Dir(databricksCLIPath))
	}
	if geniePath != "" {
		extraPaths = append(extraPaths, filepath.Dir(geniePath))
	}

	out := make([]string, 0, len(base)+4)
	var curPath string
	pathKey := "PATH"
	for _, kv := range base {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		k, v := kv[:eq], kv[eq+1:]
		upper := strings.ToUpper(k)
		switch upper {
		case "PATH":
			pathKey = k
			curPath = v
		case "DATABRICKS_CONFIG_FILE", "DATABRICKS_CONFIG_PROFILE", "DATABRICKS_HOST", "DATABRICKS_TOKEN":
			// Replaced below so the active desktop workspace always wins.
		default:
			out = append(out, kv)
		}
	}

	if len(extraPaths) > 0 || curPath != "" {
		parts := append(extraPaths, curPath)
		var clean []string
		for _, p := range parts {
			if p != "" {
				clean = append(clean, p)
			}
		}
		out = append(out, pathKey+"="+strings.Join(clean, string(os.PathListSeparator)))
	}
	if configFile != "" {
		out = append(out, "DATABRICKS_CONFIG_FILE="+configFile)
	}
	if profile != "" {
		out = append(out, "DATABRICKS_CONFIG_PROFILE="+profile)
	}
	return out
}

// Run executes one Genie Code CLI turn and streams parsed JSONL events to emit.
func Run(ctx context.Context, opts RunOptions, emit func(StreamEvent)) (RunResult, error) {
	if opts.CLIPath == "" {
		return RunResult{}, errors.New("Genie Code CLI is not installed")
	}
	args := BuildArgs(opts)
	cmd := exec.CommandContext(ctx, opts.CLIPath, args...)
	if opts.WorkDir != "" {
		cmd.Dir = opts.WorkDir
	}
	cmd.Env = BuildEnv(os.Environ(), opts.CLIPath, opts.DatabricksCLIPath, opts.ConfigFile, opts.Profile)
	cmd.Stdin = strings.NewReader(opts.Prompt)
	hideWindow(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return RunResult{}, fmt.Errorf("open genie stdout: %w", err)
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		return RunResult{}, fmt.Errorf("start genie: %w", err)
	}

	res := RunResult{
		ThreadID:     opts.ThreadID,
		FilesChanged: []FileChange{},
	}

	scanner := bufio.NewScanner(stdout)
	// Allow up to 4 MiB JSONL lines for large command outputs or file diffs.
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		ev, ok := ParseEventLine(opts.RunID, line)
		if !ok {
			continue
		}
		switch ev.Kind {
		case "thread":
			if ev.ThreadID != "" {
				res.ThreadID = ev.ThreadID
			}
		case "message":
			if ev.Text != "" {
				res.FinalMessage = ev.Text
			}
		case "file_change":
			if ev.Status == "completed" && len(ev.Files) > 0 {
				res.FilesChanged = append(res.FilesChanged, ev.Files...)
			}
		case "turn_done":
			res.InputTokens += ev.InputTokens
			res.OutputTokens += ev.OutputTokens
		case "error":
			if ev.Error != "" {
				res.Error = ev.Error
			}
		}
		if emit != nil {
			emit(ev)
		}
	}
	scanErr := scanner.Err()
	waitErr := cmd.Wait()

	if errors.Is(ctx.Err(), context.Canceled) {
		res.Cancelled = true
		if emit != nil {
			emit(StreamEvent{RunID: opts.RunID, Kind: "done", ThreadID: res.ThreadID, Status: "cancelled"})
		}
		return res, nil
	}

	if waitErr != nil {
		msg := res.Error
		if msg == "" {
			msg = lastNonEmptyLines(stderrBuf.String(), 4)
		}
		if msg == "" {
			msg = waitErr.Error()
		}
		res.Error = msg
		if emit != nil {
			emit(StreamEvent{RunID: opts.RunID, Kind: "error", ThreadID: res.ThreadID, Error: msg, Status: "failed"})
			emit(StreamEvent{RunID: opts.RunID, Kind: "done", ThreadID: res.ThreadID, Status: "failed", Error: msg})
		}
		return res, nil
	}
	if scanErr != nil && !errors.Is(scanErr, io.EOF) {
		res.Error = scanErr.Error()
		if emit != nil {
			emit(StreamEvent{RunID: opts.RunID, Kind: "done", ThreadID: res.ThreadID, Status: "failed", Error: res.Error})
		}
		return res, nil
	}

	status := "completed"
	if res.Error != "" {
		status = "failed"
	}
	if emit != nil {
		emit(StreamEvent{RunID: opts.RunID, Kind: "done", ThreadID: res.ThreadID, Status: status, Error: res.Error})
	}
	return res, nil
}

// ParseEventLine decodes one JSONL line from `genie exec --json`.
func ParseEventLine(runID, line string) (StreamEvent, bool) {
	var raw struct {
		Type     string `json:"type"`
		ThreadID string `json:"thread_id"`
		Message  string `json:"message"`
		Error    *struct {
			Message string `json:"message"`
		} `json:"error"`
		Usage *struct {
			InputTokens  int `json:"input_tokens"`
			OutputTokens int `json:"output_tokens"`
		} `json:"usage"`
		Item *struct {
			ID               string       `json:"id"`
			Type             string       `json:"type"`
			Text             string       `json:"text"`
			Command          string       `json:"command"`
			AggregatedOutput string       `json:"aggregated_output"`
			ExitCode         *int         `json:"exit_code"`
			Status           string       `json:"status"`
			Changes          []FileChange `json:"changes"`
			Server           string       `json:"server"`
			Tool             string       `json:"tool"`
			Query            string       `json:"query"`
			Message          string       `json:"message"`
			Error            *struct {
				Message string `json:"message"`
			} `json:"error"`
		} `json:"item"`
	}
	if err := json.Unmarshal([]byte(line), &raw); err != nil || raw.Type == "" {
		return StreamEvent{}, false
	}

	ev := StreamEvent{RunID: runID}
	switch raw.Type {
	case "thread.started":
		ev.Kind = "thread"
		ev.ThreadID = raw.ThreadID
		ev.Status = "started"
		return ev, true

	case "turn.completed":
		ev.Kind = "turn_done"
		ev.Status = "completed"
		if raw.Usage != nil {
			ev.InputTokens = raw.Usage.InputTokens
			ev.OutputTokens = raw.Usage.OutputTokens
		}
		return ev, true

	case "turn.failed":
		ev.Kind = "error"
		ev.Status = "failed"
		if raw.Error != nil {
			ev.Error = raw.Error.Message
		}
		if ev.Error == "" {
			ev.Error = raw.Message
		}
		return ev, true

	case "error":
		ev.Kind = "error"
		ev.Status = "failed"
		ev.Error = raw.Message
		if ev.Error == "" && raw.Error != nil {
			ev.Error = raw.Error.Message
		}
		return ev, true

	case "item.started", "item.updated", "item.completed":
		if raw.Item == nil {
			return StreamEvent{}, false
		}
		ev.ItemID = raw.Item.ID
		ev.Status = itemPhase(raw.Type, raw.Item.Status)
		switch raw.Item.Type {
		case "agent_message":
			ev.Kind = "message"
			ev.Text = raw.Item.Text
			return ev, true
		case "reasoning":
			ev.Kind = "reasoning"
			ev.Text = raw.Item.Text
			return ev, true
		case "command_execution":
			ev.Kind = "tool"
			ev.Command = raw.Item.Command
			ev.Output = truncate(raw.Item.AggregatedOutput, 4000)
			ev.ExitCode = raw.Item.ExitCode
			return ev, true
		case "file_change":
			ev.Kind = "file_change"
			ev.Files = raw.Item.Changes
			return ev, true
		case "mcp_tool_call":
			ev.Kind = "tool"
			if raw.Item.Server != "" && raw.Item.Tool != "" {
				ev.Command = raw.Item.Server + "." + raw.Item.Tool
			} else if raw.Item.Tool != "" {
				ev.Command = raw.Item.Tool
			} else {
				ev.Command = "MCP tool"
			}
			if raw.Item.Error != nil {
				ev.Error = raw.Item.Error.Message
			}
			return ev, true
		case "web_search":
			ev.Kind = "tool"
			ev.Command = "Web search: " + raw.Item.Query
			return ev, true
		case "error":
			ev.Kind = "error"
			ev.Error = raw.Item.Message
			return ev, true
		}
	}
	return StreamEvent{}, false
}

func itemPhase(eventType, itemStatus string) string {
	if itemStatus == "failed" {
		return "failed"
	}
	switch eventType {
	case "item.started":
		return "started"
	case "item.updated":
		return "updated"
	case "item.completed":
		return "completed"
	default:
		return itemStatus
	}
}

func lastNonEmptyLines(s string, n int) string {
	var lines []string
	for _, l := range strings.Split(strings.TrimSpace(s), "\n") {
		if l = strings.TrimSpace(l); l != "" {
			lines = append(lines, l)
		}
	}
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}
