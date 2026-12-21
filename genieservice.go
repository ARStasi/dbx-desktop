package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/wailsapp/wails/v3/pkg/application"

	"dbx-desktop/internal/geniecli"
)

// GenieRunRequest describes one prompt sent from the SQL scratchpad or Notebook
// view to the Genie Code CLI.
type GenieRunRequest struct {
	RunID         string `json:"runId"`
	Profile       string `json:"profile"`
	Surface       string `json:"surface"` // "sql" | "notebook"
	Mode          string `json:"mode"`    // "ask" | "edit"
	ThreadID      string `json:"threadId"`
	FilePath      string `json:"filePath"`
	FileName      string `json:"fileName"`
	Prompt        string `json:"prompt"`
	Selection     string `json:"selection"`
	ActiveContent string `json:"activeContent"`
	WarehouseName string `json:"warehouseName"`
	ComputeName   string `json:"computeName"`
	CellIndex     int    `json:"cellIndex"`
	CellLanguage  string `json:"cellLanguage"`
	CellSource    string `json:"cellSource"`
	LastError     string `json:"lastError"`
	IsProd        bool   `json:"isProd"`
}

// GenieRunResponse is returned when a Genie turn finishes or is cancelled.
type GenieRunResponse struct {
	ThreadID       string                `json:"threadId"`
	FinalMessage   string                `json:"finalMessage"`
	FilesChanged   []geniecli.FileChange `json:"filesChanged"`
	FileUpdated    bool                  `json:"fileUpdated"`
	UpdatedContent string                `json:"updatedContent"`
	InputTokens    int                   `json:"inputTokens"`
	OutputTokens   int                   `json:"outputTokens"`
	Cancelled      bool                  `json:"cancelled"`
	Error          string                `json:"error,omitempty"`
}

// GenieService bridges the desktop UI to the locally installed Genie Code CLI.
type GenieService struct {
	ws *WorkspaceService

	// Optional hooks for unit tests.
	emit     func(geniecli.StreamEvent)
	detectFn func(ctx context.Context) geniecli.Info

	mu       sync.Mutex
	detectMu sync.Mutex
	info     *geniecli.Info
	running  map[string]context.CancelFunc
}

// NewGenieService creates a GenieService sharing the workspace service's config
// path and Databricks CLI detection.
func NewGenieService(ws *WorkspaceService) *GenieService {
	return &GenieService{
		ws:      ws,
		running: map[string]context.CancelFunc{},
	}
}

// Status reports whether the Genie Code CLI is installed and whether the
// Databricks CLI meets Genie's minimum version requirement.
func (s *GenieService) Status(refresh bool) geniecli.Info {
	if !refresh {
		s.mu.Lock()
		if s.info != nil {
			info := *s.info
			s.mu.Unlock()
			return info
		}
		s.mu.Unlock()
	}
	// Run CLI detection outside s.mu so Cancel() and Run() never stall.
	s.detectMu.Lock()
	defer s.detectMu.Unlock()
	if !refresh {
		s.mu.Lock()
		if s.info != nil {
			info := *s.info
			s.mu.Unlock()
			return info
		}
		s.mu.Unlock()
	}
	var info geniecli.Info
	if s.detectFn != nil {
		info = s.detectFn(context.Background())
	} else {
		db := s.ws.cliInfo(refresh)
		info = geniecli.Detect(context.Background(), db)
	}
	s.mu.Lock()
	s.info = &info
	s.mu.Unlock()
	return info
}

// Doctor runs `genie doctor --json` against the chosen workspace profile.
func (s *GenieService) Doctor(profile string) (geniecli.DoctorSummary, error) {
	info := s.Status(false)
	if !info.Found {
		info = s.Status(true)
	}
	if !info.Found {
		return geniecli.DoctorSummary{}, errors.New("Genie Code CLI is not installed")
	}
	db := s.ws.cliInfo(false)
	return geniecli.Doctor(context.Background(), info.Path, db.Path, s.ws.cfgPath, profile)
}

// Run executes one Genie Code CLI turn, emitting live `genie-event` updates
// while it runs and checking whether the active file was edited on disk.
func (s *GenieService) Run(req GenieRunRequest) (GenieRunResponse, error) {
	promptText := strings.TrimSpace(req.Prompt)
	if promptText == "" {
		return GenieRunResponse{}, errors.New("prompt is empty")
	}
	if req.RunID == "" {
		return GenieRunResponse{}, errors.New("runId is required")
	}

	info := s.Status(false)
	if !info.Found {
		info = s.Status(true)
	}
	if !info.Found {
		return GenieRunResponse{}, errors.New("Genie Code CLI is not installed")
	}

	mode := geniecli.ModeAsk
	if req.Mode == geniecli.ModeEdit {
		mode = geniecli.ModeEdit
	}

	var host string
	if req.Profile != "" && s.ws != nil {
		if p, err := s.ws.profile(req.Profile); err == nil {
			host = p.Host
		}
	}

	workDir := ""
	var beforeBytes []byte
	var hadFile bool
	if req.FilePath != "" {
		workDir = filepath.Dir(req.FilePath)
		if b, err := os.ReadFile(req.FilePath); err == nil {
			beforeBytes = b
			hadFile = true
		}
	}
	if workDir == "" {
		workDir, _ = os.UserHomeDir()
	}

	fullPrompt := geniecli.BuildPrompt(geniecli.PromptContext{
		Surface:       req.Surface,
		Profile:       req.Profile,
		Host:          host,
		IsProd:        req.IsProd,
		Mode:          mode,
		FilePath:      req.FilePath,
		FileName:      req.FileName,
		WarehouseName: req.WarehouseName,
		ComputeName:   req.ComputeName,
		Selection:     req.Selection,
		ActiveContent: req.ActiveContent,
		CellIndex:     req.CellIndex,
		CellLanguage:  req.CellLanguage,
		CellSource:    req.CellSource,
		LastError:     req.LastError,
		Prompt:        promptText,
		IsFollowUp:    req.ThreadID != "",
	})

	ctx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.running[req.RunID] = cancel
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.running, req.RunID)
		s.mu.Unlock()
		cancel()
	}()

	var dbCLIPath, cfgPath string
	if s.ws != nil {
		dbCLIPath = s.ws.cliInfo(false).Path
		cfgPath = s.ws.cfgPath
	}

	runRes, err := geniecli.Run(ctx, geniecli.RunOptions{
		RunID:             req.RunID,
		CLIPath:           info.Path,
		DatabricksCLIPath: dbCLIPath,
		ConfigFile:        cfgPath,
		Profile:           req.Profile,
		WorkDir:           workDir,
		ThreadID:          req.ThreadID,
		Mode:              mode,
		Prompt:            fullPrompt,
	}, s.emitEvent)
	if err != nil {
		return GenieRunResponse{}, err
	}

	resp := GenieRunResponse{
		ThreadID:     runRes.ThreadID,
		FinalMessage: runRes.FinalMessage,
		FilesChanged: runRes.FilesChanged,
		InputTokens:  runRes.InputTokens,
		OutputTokens: runRes.OutputTokens,
		Cancelled:    runRes.Cancelled,
		Error:        runRes.Error,
	}

	if req.FilePath != "" {
		if afterBytes, rerr := os.ReadFile(req.FilePath); rerr == nil {
			if !hadFile || !bytes.Equal(beforeBytes, afterBytes) {
				resp.FileUpdated = true
				resp.UpdatedContent = string(afterBytes)
			}
		}
	}

	return resp, nil
}

// Cancel stops a running Genie turn.
func (s *GenieService) Cancel(runID string) {
	s.mu.Lock()
	cancel := s.running[runID]
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// ServiceShutdown cancels any active Genie CLI processes when the app exits.
func (s *GenieService) ServiceShutdown() error {
	s.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.running))
	for _, c := range s.running {
		cancels = append(cancels, c)
	}
	s.running = map[string]context.CancelFunc{}
	s.mu.Unlock()
	for _, c := range cancels {
		c()
	}
	return nil
}

func (s *GenieService) emitEvent(ev geniecli.StreamEvent) {
	if s.emit != nil {
		s.emit(ev)
		return
	}
	if app := application.Get(); app != nil {
		app.Event.Emit("genie-event", ev)
	}
}
