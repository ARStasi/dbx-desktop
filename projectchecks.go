package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"dbx-desktop/internal/bundles"
	"dbx-desktop/internal/nbexec"
	"dbx-desktop/internal/projects"
	"dbx-desktop/internal/sqlexec"
	"github.com/databricks/databricks-sdk-go/service/catalog"
)

type CheckEvent struct {
	At          int64    `json:"at"`
	Name        string   `json:"name"`
	Status      string   `json:"status"`
	Digest      string   `json:"digest"`
	Profile     string   `json:"profile"`
	Host        string   `json:"host"`
	Actor       string   `json:"actor"`
	WorkspaceID string   `json:"workspaceId"`
	Stage       string   `json:"stage"`
	Target      string   `json:"target"`
	Delivery    string   `json:"delivery"`
	RunID       string   `json:"runId"`
	Required    []string `json:"required"`
	Link        string   `json:"link"`
	Cleanup     string   `json:"cleanup"`
}

type CheckPlan struct {
	Target    CheckEvent       `json:"target"`
	Checks    []projects.Check `json:"checks"`
	Python    string           `json:"python"`
	Warehouse string           `json:"warehouse"`
	Cluster   string           `json:"cluster"`
	Catalog   string           `json:"catalog"`
	Schema    string           `json:"schema"`
	History   []CheckEvent     `json:"history"`
	Missing   []string         `json:"missing"`
	Strict    bool             `json:"strict"`
}

type CheckRequest struct {
	ProjectID    string   `json:"projectId"`
	Stage        string   `json:"stage"`
	Scope        JobScope `json:"scope"`
	Names        []string `json:"names"`
	Digest       string   `json:"digest"`
	RunID        string   `json:"runId"`
	Confirmed    bool     `json:"confirmed"`
	TypedProfile string   `json:"typedProfile"`
	CreateSchema bool     `json:"createSchema"`
}

var (
	pythonPathOnce  sync.Once
	cachedPython    string
	simpleCatalogRe = regexp.MustCompile("^[a-zA-Z_][a-zA-Z0-9_]*$")
)

func checkPython() string {
	pythonPathOnce.Do(func() {
		for _, name := range []string{"python3", "python"} {
			if p, err := exec.LookPath(name); err == nil {
				cachedPython = p
				return
			}
		}
	})
	return cachedPython
}

func (s *ProjectService) historyPath(id, stage string) string {
	return filepath.Join(s.ws.store.Dir(), "project-history", fmt.Sprintf("%x.json", sha256.Sum256([]byte(id+"\x00"+stage))))
}

func (s *ProjectService) history(id, stage string) []CheckEvent {
	data, err := os.ReadFile(s.historyPath(id, stage))
	var events []CheckEvent
	if err == nil {
		if json.Unmarshal(data, &events) != nil {
			return nil
		}
	}
	return events
}

func (s *ProjectService) recordCheck(id string, e CheckEvent) error {
	return s.recordChecks(id, []CheckEvent{e})
}

func (s *ProjectService) recordChecks(id string, batch []CheckEvent) error {
	if len(batch) == 0 {
		return nil
	}
	s.checksMu.Lock()
	defer s.checksMu.Unlock()
	now := time.Now().UnixMilli()
	stage := batch[0].Stage
	path := s.historyPath(id, stage)
	existing := s.history(id, stage)
	events := make([]CheckEvent, 0, len(batch)+len(existing))
	// Preserve reverse insertion order (last item in batch is newest).
	for i := len(batch) - 1; i >= 0; i-- {
		ev := batch[i]
		ev.At = now
		events = append(events, ev)
	}
	events = append(events, existing...)
	if len(events) > 500 {
		// Keep the last verified deployment even when many tests ran afterwards.
		for _, ev := range events[500:] {
			if ev.Name == "@deploy" && ev.Status == "passed" {
				events[499] = ev
				break
			}
		}
		events = events[:500]
	}
	data, err := json.Marshal(events)
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), "history-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(file.Name(), path)
}

func missingChecks(target CheckEvent, history []CheckEvent) []string {
	var missing []string
	for _, name := range target.Required {
		idx := slices.IndexFunc(history, func(e CheckEvent) bool { return e.Name == name })
		if idx < 0 || history[idx].Status != "passed" || target.Digest == "" || target.Digest != history[idx].Digest ||
			history[idx].Actor != target.Actor || history[idx].WorkspaceID != target.WorkspaceID || history[idx].Profile != target.Profile || history[idx].Host != target.Host || history[idx].Stage != target.Stage || history[idx].Target != target.Target {
			missing = append(missing, name)
		}
	}
	return missing
}

func (s *ProjectService) checkTarget(id string, st projects.StageConfig, profile, dir string, identity JobScope) (CheckPlan, error) {
	var p CheckPlan
	snapshot, files, err := projects.TestInputs(dir)
	if err != nil {
		return p, err
	}
	p.Checks, err = projects.LoadChecks(dir, st.Name, files)
	if err != nil {
		return p, err
	}
	p.Python = checkPython()
	p.Target = CheckEvent{Profile: profile, Stage: st.Name, Target: st.Target, Delivery: st.Delivery, Required: st.RequiredChecks}
	p.Warehouse = st.CheckValue("warehouse_id", st.WarehouseID)
	p.Catalog = st.CheckValue("catalog", st.Catalog)
	p.Schema = st.CheckValue("schema", st.Schema)
	if profile != "" {
		cfg, err := s.ws.profile(profile)
		if err != nil {
			return p, err
		}
		p.Target.Host = cfg.Host
		if st.Host != "" && normalizeHost(st.Host) != normalizeHost(cfg.Host) {
			return p, errors.New("profile host differs from the stage target")
		}
		meta, err := s.ws.store.Meta(profile)
		if err != nil {
			return p, err
		}
		p.Cluster = meta.Execution.DefaultClusterID
		if p.Warehouse == "" {
			p.Warehouse = meta.Execution.DefaultWarehouseID
		}
		p.Strict = meta.Prod || meta.Security.Level == "strict" || st.Mode == "production"
		if identity.Profile == profile && s.ws.pool.connected(profile, identity.User) != nil {
			p.Target.Actor = identity.User
			p.Target.WorkspaceID = identity.WorkspaceID
		}
	}
	p.Target.Digest = fmt.Sprintf("%x", recoveryHash([]any{snapshot, st, p.Target, p.Python, p.Warehouse, p.Cluster}))
	p.History = s.history(id, st.Name)
	p.Missing = missingChecks(p.Target, p.History)
	return p, nil
}

func (s *ProjectService) ProjectChecks(id, stage string, identity JobScope) (CheckPlan, error) {
	d, err := s.loadProjectConfig(id)
	if err != nil {
		return CheckPlan{}, err
	}
	st, ok := findStage(d.Pipeline, stage)
	if !ok {
		return CheckPlan{}, errors.New("select a project stage")
	}
	return s.checkTarget(id, st, d.StageProfiles[st.Name], d.Entry.Path, identity)
}

func (s *ProjectService) RunProjectChecks(req CheckRequest) (CheckPlan, error) {
	if !req.Confirmed || req.RunID == "" || len(req.Names) == 0 {
		return CheckPlan{}, errors.New("review and approve at least one check")
	}
	p, err := s.ProjectChecks(req.ProjectID, req.Stage, req.Scope)
	if err != nil {
		return p, err
	}
	if p.Target.Digest != req.Digest {
		return p, errors.New("inputs changed since preview, refresh checks")
	}
	if p.Strict && (p.Target.Profile == "" || req.TypedProfile != p.Target.Profile) {
		return p, errors.New("type the target profile before running trusted code")
	}
	entry, err := s.findEntry(req.ProjectID)
	if err != nil {
		return p, err
	}
	if p.Target.Profile != "" {
		if err := s.checkWriteAllowed(p.Target.Profile, "run project code"); err != nil {
			return p, err
		}
	}
	var selected []projects.Check
	remote := req.CreateSchema || len(p.Target.Required) > 0
	for _, name := range req.Names {
		i := slices.IndexFunc(p.Checks, func(c projects.Check) bool { return c.Name == name })
		if i < 0 {
			return p, errors.New("unknown test selection")
		}
		selected = append(selected, p.Checks[i])
		remote = remote || p.Checks[i].Kind != "pytest"
	}
	ctx, cancel := s.registerRun(req.RunID)
	defer s.finishRun(req.RunID, cancel)
	var c *apiClients
	if remote {
		if p.Target.WorkspaceID == "" || p.Target.Actor == "" {
			return p, errors.New("connect to the bound workspace and verify the workspace ID first")
		}
		c, err = s.ws.verifiedClient(ctx, p.Target.Profile, p.Target.Actor, p.Target.WorkspaceID, "projects")
		if err != nil {
			return p, err
		}
	}
	event := p.Target
	event.RunID = req.RunID
	// Supersede old passes before starting. A crash, cancellation or failed
	// write cannot turn an unfinished result into a successful check.
	pendingBatch := make([]CheckEvent, 0, len(selected))
	for _, check := range selected {
		ev := event
		ev.Name = check.Name
		if req.CreateSchema {
			ev.Digest = fmt.Sprintf("%x", recoveryHash([]string{p.Target.Digest, "isolated"}))
		}
		ev.Status = "pending"
		pendingBatch = append(pendingBatch, ev)
	}
	if err = s.recordChecks(req.ProjectID, pendingBatch); err != nil {
		return p, err
	}
	if req.CreateSchema {
		if !simpleCatalogRe.MatchString(p.Catalog) {
			return p, errors.New("select a simple stage catalog before provisioning a test schema")
		}
		p.Schema = "dbx_test_" + strings.ToLower(rand.Text())
		full := p.Catalog + "." + p.Schema
		create, stop := context.WithTimeout(ctx, 30*time.Second)
		const schemas = "/api/2.1/unity-catalog/schemas"
		body, _ := json.Marshal(catalog.CreateSchema{CatalogName: p.Catalog, Name: p.Schema})
		var created catalog.SchemaInfo
		response, e := submitOnce(create, c, "POST", schemas, "application/json", bytes.NewReader(body), int64(len(body)))
		if e == nil {
			e = json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&created)
			response.Body.Close()
		}
		stop()
		if e != nil || created.SchemaId == "" || created.FullName != full {
			return p, fmt.Errorf("creation unverified, inspect %s for leftovers", full)
		}
		defer func() {
			cleanup, stop := context.WithTimeout(context.Background(), 20*time.Second)
			defer stop()
			client, verifyErr := s.ws.verifiedClient(cleanup, p.Target.Profile, p.Target.Actor, p.Target.WorkspaceID, "projects")
			if verifyErr == nil && client == c && s.checkWriteAllowed(p.Target.Profile, "remove temporary test schema") == nil {
				current, e := c.schemas.GetByFullName(cleanup, full)
				if e == nil && current.SchemaId == created.SchemaId && current.FullName == full {
					// A nonempty schema must survive. Never cascade, even if a test failed.
					response, e := submitOnce(cleanup, c, "DELETE", schemas+"/"+full+"?force=false", "application/json", nil, 0)
					if e == nil {
						response.Body.Close()
						return
					}
				}
			}
			event.Name = "@cleanup"
			event.Status = "incomplete"
			event.Cleanup = full
			_ = s.recordCheck(req.ProjectID, event)
		}()
	}
	for _, check := range selected {
		event.Name = check.Name
		event.Status = "cancelled"
		if ctx.Err() == nil {
			run, stop := context.WithTimeout(ctx, time.Duration(check.Timeout)*time.Second)
			event.Status = runCheck(run, c, entry.Path, p, check)
			if run.Err() == context.DeadlineExceeded {
				event.Status = "timed out"
			} else if run.Err() != nil {
				event.Status = "cancelled"
			}
			stop()
		}
		if err = s.recordCheck(req.ProjectID, event); err != nil {
			return p, err
		}
	}
	next, err := s.ProjectChecks(req.ProjectID, req.Stage, req.Scope)
	if err == nil && next.Target.Digest != p.Target.Digest {
		return next, errors.New("project changed during tests, results are stale")
	}
	return next, err
}

func runCheck(ctx context.Context, c *apiClients, root string, p CheckPlan, check projects.Check) string {
	if check.Kind == "pytest" {
		if p.Python == "" {
			return "Python unavailable"
		}
		dir, err := os.MkdirTemp("", "dbx-check-*")
		if err != nil {
			return "execution failed"
		}
		defer os.RemoveAll(dir)
		report := filepath.Join(dir, "report.xml")
		cmd := exec.CommandContext(ctx, p.Python, "-m", "pytest", "-q", "-p", "no:cacheprovider", "--junitxml="+report, "--", check.Path)
		cmd.Dir = root
		cmd.Env = append(os.Environ(), "PYTHONDONTWRITEBYTECODE=1", "DBX_TEST_SCHEMA="+p.Schema, "DBX_TEST_CATALOG="+p.Catalog, "DBX_TEST_STAGE="+p.Target.Stage)
		runErr := cmd.Run()
		b, e := os.ReadFile(report)
		if e != nil {
			return "execution failed"
		}
		return pytestOutcome(b, runErr)
	}
	dir, err := os.OpenRoot(root)
	if err != nil {
		return "execution failed"
	}
	defer dir.Close()
	b, err := dir.ReadFile(check.Path)
	if err != nil {
		return "execution failed"
	}
	if check.Kind == "sql" {
		if p.Warehouse == "" {
			return "warehouse unavailable"
		}
		wh, err := c.warehouses.GetById(ctx, p.Warehouse)
		if err != nil || wh.Id != p.Warehouse || wh.State != "RUNNING" {
			return "running warehouse required"
		}
		query, want, err := projects.AssertionSQL(check, string(b))
		if err != nil {
			return "invalid SQL check"
		}
		result := sqlexec.RunWithOptions(ctx, c.api, p.Warehouse, query, sqlexec.Options{Catalog: p.Catalog, Schema: p.Schema, RowLimit: 2})
		if result.Status != "SUCCEEDED" {
			return "execution failed"
		}
		if result.Truncated || len(result.Rows) != 1 || len(result.Rows[0]) != 1 || result.Rows[0][0] == nil || *result.Rows[0][0] != want {
			return "assertion failed"
		}
		return "passed"
	}
	if p.Cluster == "" || p.Cluster == "serverless" {
		return "classic cluster required"
	}
	if strings.Contains(string(b), "# MAGIC") {
		return "unsupported notebook magic"
	}
	cluster, err := c.clusters.GetByClusterId(ctx, p.Cluster)
	if err != nil || cluster.ClusterId != p.Cluster || cluster.State != "RUNNING" {
		return "running cluster required"
	}
	id, err := nbexec.CreateContext(ctx, c.api, p.Cluster)
	if err != nil {
		return "execution failed"
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		nbexec.DestroyContext(cleanup, c.api, p.Cluster, id)
	}()
	params, _ := json.Marshal(check.Parameters)
	code := fmt.Sprintf("import json\ndbx_parameters = json.loads(%q) or {}\ndbx_test_catalog = %q\ndbx_test_schema = %q\n", string(params), p.Catalog, p.Schema) + string(b)
	o, err := nbexec.Run(ctx, c.api, p.Cluster, id, code)
	if err != nil || o.Status != "finished" {
		if strings.Contains(o.Error+o.Detail, "AssertionError") {
			return "assertion failed"
		}
		return "execution failed"
	}
	return "passed"
}

func pytestOutcome(report []byte, runErr error) string {
	var xmlReport struct {
		Suites []struct {
			Tests    int `xml:"tests,attr"`
			Failures int `xml:"failures,attr"`
			Errors   int `xml:"errors,attr"`
			Skipped  int `xml:"skipped,attr"`
		} `xml:"testsuite"`
	}
	if xml.Unmarshal(report, &xmlReport) != nil || len(xmlReport.Suites) == 0 {
		return "execution failed"
	}
	for _, suite := range xmlReport.Suites {
		if suite.Errors > 0 || suite.Tests == 0 {
			return "execution failed"
		}
		if suite.Failures > 0 {
			return "assertion failed"
		}
		if suite.Skipped > 0 {
			return "skipped"
		}
	}
	if runErr != nil {
		return "execution failed"
	}
	return "passed"
}

func (s *ProjectService) deployWithEvidence(ctx context.Context, opts bundles.Options, st projects.StageConfig) (bundles.RunResult, error) {
	history := s.history(opts.ProjectID, st.Name)
	scope := JobScope{Profile: opts.Profile}
	for _, e := range history {
		if e.Profile == opts.Profile && e.Actor != "" {
			scope.User = e.Actor
			scope.WorkspaceID = e.WorkspaceID
			break
		}
	}
	p, err := s.checkTarget(opts.ProjectID, st, opts.Profile, opts.ProjectDir, scope)
	if len(st.RequiredChecks) > 0 {
		if err != nil {
			return bundles.RunResult{}, err
		}
		for _, name := range st.RequiredChecks {
			if !slices.ContainsFunc(p.Checks, func(c projects.Check) bool { return c.Name == name }) {
				return bundles.RunResult{}, fmt.Errorf("required check %q is unavailable", name)
			}
		}
		if len(p.Missing) > 0 {
			return bundles.RunResult{}, fmt.Errorf("required checks are missing, stale or unsuccessful: %s", strings.Join(p.Missing, ", "))
		}
		if p.Target.WorkspaceID == "" || p.Target.Actor == "" {
			return bundles.RunResult{}, errors.New("verified test identity is unavailable")
		}
		if _, err = s.ws.verifiedClient(ctx, opts.Profile, p.Target.Actor, p.Target.WorkspaceID, "projects"); err != nil {
			return bundles.RunResult{}, err
		}
	}
	verified := len(st.RequiredChecks) > 0
	if !verified && err == nil && p.Target.Actor != "" && p.Target.WorkspaceID != "" {
		_, verificationErr := s.ws.verifiedClient(ctx, p.Target.Profile, p.Target.Actor, p.Target.WorkspaceID, "projects")
		verified = verificationErr == nil
	}
	e := p.Target
	if err != nil {
		e = CheckEvent{Stage: st.Name, Target: st.Target, Profile: opts.Profile, Delivery: st.Delivery}
	}
	e.RunID = opts.RunID
	e.Name = "@deploy"
	e.Status = "started"
	_ = s.recordCheck(opts.ProjectID, e)
	result := bundles.Deploy(ctx, opts, s.emitBundleEvent)
	e.Status = "failed"
	if result.Cancelled {
		e.Status = "cancelled"
	} else if result.Success {
		e.Status = "unverified"
		if after, err := s.checkTarget(opts.ProjectID, st, opts.Profile, opts.ProjectDir, scope); err == nil && verified && e.Digest != "" && after.Target.Digest == e.Digest {
			e.Status = "passed"
		}
	}
	_ = s.recordCheck(opts.ProjectID, e)
	return result, nil
}
