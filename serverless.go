package main

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"dbx-desktop/internal/nbexec"
	"dbx-desktop/internal/pykernel"
)

// Serverless notebooks run in a local Python process with Databricks Connect:
// Python state and plain Python code stay on this computer, and Spark and SQL
// run on serverless compute. The app manages one local runtime automatically
// on first use so the user only needs to pick Serverless and run code.

func (s *NotebookService) serverlessStatus() pykernel.Env {
	if s.envStatusFn != nil {
		return s.envStatusFn(s.pyRoot)
	}
	return pykernel.Status(s.pyRoot)
}

func (s *NotebookService) ensureServerlessEnv(ctx context.Context, runID string) (pykernel.Env, error) {
	if env := s.serverlessStatus(); env.Ready {
		return env, nil
	}
	s.emitProgress(runID, "Preparing serverless compute (first run only)…", false)
	select {
	case <-s.envLock:
	case <-ctx.Done():
		return pykernel.Env{}, ctx.Err()
	}
	defer func() { s.envLock <- struct{}{} }()

	if env := s.serverlessStatus(); env.Ready {
		return env, nil
	}
	setupCtx, cancel := context.WithTimeout(ctx, 20*time.Minute)
	defer cancel()
	if s.setupEnvFn != nil {
		return s.setupEnvFn(setupCtx, s.pyRoot)
	}
	return pykernel.SetUp(setupCtx, s.pyRoot)
}

func failedServerlessOutput(err error) nbexec.Output {
	f := nbexec.Failed(cleanErr(err))
	var missing *pykernel.MissingToolError
	if errors.As(err, &missing) {
		f.Error = missing.Error()
		f.Detail = missing.Detail()
		return f
	}
	var se *pykernel.StartError
	if errors.As(err, &se) {
		f.Detail = se.Detail
	}
	if errors.Is(err, pykernel.ErrGone) {
		f.Error = "The Python session stopped unexpectedly, so variables from earlier cells are gone. " + cleanErr(err)
	}
	return f
}

func cancelledOutput() nbexec.Output {
	o := nbexec.Failed("")
	o.Status = "cancelled"
	return o
}

// PipInstall installs packages into the managed local runtime for serverless
// notebooks, for %pip install cells. If the runtime is not yet set up, it is
// prepared automatically first.
func (s *NotebookService) PipInstall(args, runID string) CellRun {
	start := time.Now()
	ctx, cancel := s.registerRun(runID)
	defer s.finishRun(runID, cancel)

	if _, err := s.ensureServerlessEnv(ctx, runID); err != nil {
		if ctx.Err() != nil {
			return CellRun{Output: cancelledOutput()}
		}
		return CellRun{Output: failedServerlessOutput(err)}
	}

	s.emitProgress(runID, "Installing packages…", false)
	pipCtx, pipCancel := context.WithTimeout(ctx, 10*time.Minute)
	defer pipCancel()
	out, err := pykernel.PipInstall(pipCtx, s.pyRoot, strings.Fields(args))
	if err != nil {
		if ctx.Err() != nil {
			return CellRun{Output: cancelledOutput()}
		}
		return CellRun{Output: failedServerlessOutput(err)}
	}
	res := nbexec.Output{
		Status:     "finished",
		Kind:       "none",
		Text:       out,
		Columns:    []nbexec.Column{},
		Rows:       [][]*string{},
		Images:     []string{},
		ImageNotes: []string{},
		DurationMs: time.Since(start).Milliseconds(),
	}
	if strings.TrimSpace(out) != "" {
		res.Kind = "text"
	}
	return CellRun{Output: res}
}

func (s *NotebookService) runServerless(profile, notebookPath, code, runID string) CellRun {
	ctx, cancel := s.registerRun(runID)
	defer s.finishRun(runID, cancel)

	env, err := s.ensureServerlessEnv(ctx, runID)
	if err != nil {
		if ctx.Err() != nil {
			return CellRun{Output: cancelledOutput()}
		}
		return CellRun{Output: failedServerlessOutput(err)}
	}

	key := sessionKey(profile, notebookPath)
	// A notebook runs on one compute at a time; leaving a cluster ends its session.
	s.sessions.End(ctx, key)

	startFn := s.startKernelFn
	if startFn == nil {
		startFn = pykernel.Start
	}
	start := func(ctx context.Context) (*pykernel.Kernel, error) {
		s.emitProgress(runID, "Connecting to Serverless…", false)
		k, err := startFn(ctx, pykernel.Config{
			Python:     pykernel.PythonPath(env.Dir),
			DriverPath: filepath.Join(s.pyRoot, "driver.py"),
			Profile:    profile,
			ConfigFile: s.pool.cfgPath,
			CLIPath:    s.pool.cliPath(),
		})
		if err == nil {
			s.emitProgress(runID, "Running on Serverless", false)
		}
		return k, err
	}
	if s.kernels.Active(key) {
		s.emitProgress(runID, "Running on Serverless", false)
	}
	out, info, err := s.kernels.Run(ctx, key, s.kernelIdentity(profile), start, code)
	if err != nil {
		if ctx.Err() != nil {
			res := cancelledOutput()
			s.recordHistory(profile, ServerlessID, "Serverless", notebookPath, "python", code, res)
			return CellRun{Output: res, Started: info.Started, Lost: info.Lost}
		}
		res := failedServerlessOutput(err)
		s.recordHistory(profile, ServerlessID, "Serverless", notebookPath, "python", code, res)
		return CellRun{Output: res, Started: info.Started, Lost: info.Lost}
	}
	s.recordHistory(profile, ServerlessID, "Serverless", notebookPath, "python", code, out)
	return CellRun{Output: out, Started: info.Started, Lost: info.Lost}
}

func (s *NotebookService) kernelIdentity(profile string) string {
	s.pool.mu.RLock()
	defer s.pool.mu.RUnlock()
	if c := s.pool.clients[profile]; c != nil && c.connectedUser != "" {
		return profile + "\x00" + c.api.Config.Host + "\x00" + c.connectedUser
	}
	return profile
}

func (s *NotebookService) InspectSession(ctx context.Context, profile, user, workspaceID, path string) ([]pykernel.Variable, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	c, err := s.ws.verifiedClient(ctx, profile, user, workspaceID, "notebooks")
	if err != nil {
		return nil, err
	}
	spec := profile + "\x00" + c.api.Config.Host + "\x00" + user
	vars, err := s.kernels.Inspect(ctx, sessionKey(profile, path), spec)
	if s.pool.connected(profile, user) != c {
		return nil, errors.New("workspace disconnected")
	}
	return vars, err
}
