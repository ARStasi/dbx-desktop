package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"dbx-desktop/internal/discovery"
	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/sqlexec"
)

type ImportReview struct {
	SQL           string `json:"sql"`
	Ticket        string `json:"ticket"`
	SourceVersion string `json:"sourceVersion"`
}
type ImportApproval struct {
	Confirmed    bool   `json:"confirmed"`
	TypedProfile string `json:"typedProfile"`
	AllowStart   bool   `json:"allowStart"`
}
type pendingImport struct {
	identity discovery.Identity
	request  discovery.Import
	review   ImportReview
	expiry   time.Time
}

type singleSubmission struct{ client *apiClients }

func (d singleSubmission) Do(ctx context.Context, method, endpoint string, headers map[string]string, query map[string]any, request, response any, visitors ...func(*http.Request) error) error {
	if method != "POST" || endpoint != "/api/2.0/sql/statements" {
		return d.client.api.Do(ctx, method, endpoint, headers, query, request, response, visitors...)
	}
	b, err := json.Marshal(request)
	if err != nil {
		return err
	}
	resp, err := submitOnce(ctx, d.client, method, endpoint, "application/json", bytes.NewReader(b), int64(len(b)))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return json.NewDecoder(io.LimitReader(resp.Body, 32<<20)).Decode(response)
}

func (s *WorkspaceService) importClient(ctx context.Context, id discovery.Identity, file string, write bool, approval ImportApproval) (*apiClients, settings.WorkspaceMeta, error) {
	meta, err := s.store.Meta(id.Profile)
	if err != nil {
		return nil, meta, err
	}
	if err = discovery.ImportPolicy(id, meta, write, approval.Confirmed, approval.TypedProfile); err != nil {
		return nil, meta, err
	}
	parts, _, err := discovery.ImportSource(file)
	if err != nil {
		return nil, meta, err
	}
	prefs, err := s.store.Catalogs(id.Profile)
	if err != nil {
		return nil, meta, err
	}
	if !discovery.Visible(parts.Catalog, meta, prefs) {
		return nil, meta, errors.New("Source catalog hidden by workspace settings.")
	}
	c, err := s.verifiedClient(ctx, id.Profile, id.User, id.WorkspaceID, "data")
	return c, meta, err
}

func (s *WorkspaceService) UploadImport(ctx context.Context, id discovery.Identity, local, remote string, approval ImportApproval) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	c, _, err := s.importClient(ctx, id, remote, true, approval)
	if err != nil {
		return err
	}
	if !filepath.IsAbs(local) || filepath.Base(local) != path.Base(remote) {
		return errors.New("Select a single local file matching the remote name.")
	}
	info, err := os.Lstat(local)
	if err != nil || !info.Mode().IsRegular() {
		return errors.New("Select a regular file.")
	}
	kind, err := statPath(ctx, c.files, remote)
	if err != nil {
		return err
	}
	if kind != "" {
		return errors.New("The remote path already exists. Choose the existing source or another folder.")
	}
	f, err := os.Open(local)
	if err != nil {
		return cleanFileErr(err)
	}
	defer f.Close()
	if s.pool.connected(id.Profile, id.User) != c {
		return errors.New("Workspace disconnected.")
	}
	endpoint := "/api/2.0/fs/files" + (&url.URL{Path: remote}).EscapedPath() + "?overwrite=false"
	resp, err := submitOnce(ctx, c, "PUT", endpoint, "application/octet-stream", f, info.Size())
	if err != nil {
		return err
	}
	drainAndClose(resp.Body)
	return nil
}

func (s *WorkspaceService) checkImport(ctx context.Context, c *apiClients, id discovery.Identity, in discovery.Import) (string, error) {
	if in.WarehouseID == "" || strings.ContainsAny(in.WarehouseID, "/?#%") {
		return "", errors.New("Select a warehouse.")
	}
	info, err := c.files.GetMetadataByFilePath(ctx, in.Path)
	if err != nil {
		return "", remoteErr(err)
	}
	if in.Action == "create" {
		prefs, err := s.store.Catalogs(id.Profile)
		if err != nil {
			return "", err
		}
		meta, err := s.store.Meta(id.Profile)
		if err != nil {
			return "", err
		}
		if !discovery.Visible(in.Destination.Catalog, meta, prefs) {
			return "", errors.New("Destination catalog hidden by workspace settings.")
		}
		exists, err := c.tables.ExistsByFullName(ctx, in.Destination.FullName())
		if err != nil {
			return "", errors.New(cleanErr(err))
		}
		if exists.TableExists {
			return "", errors.New("Table already exists. Choose a new name.")
		}
	}
	return fmt.Sprintf("%d bytes · %s", info.ContentLength, info.LastModified), nil
}

func (s *WorkspaceService) ReviewImport(ctx context.Context, id discovery.Identity, in discovery.Import) (ImportReview, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var plan ImportReview
	c, meta, err := s.importClient(ctx, id, in.Path, false, ImportApproval{})
	if err != nil {
		return plan, err
	}
	plan.Ticket = rand.Text()
	plan.SQL, err = discovery.ImportSQL(in, plan.Ticket, meta.Execution.RowLimit)
	if err != nil {
		return plan, err
	}
	plan.SourceVersion, err = s.checkImport(ctx, c, id, in)
	if err != nil {
		return plan, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.imports == nil {
		s.imports = make(map[string]pendingImport)
	}
	for key, p := range s.imports {
		if time.Now().After(p.expiry) {
			delete(s.imports, key)
		}
	}
	s.imports[plan.Ticket] = pendingImport{id, in, plan, time.Now().Add(10 * time.Minute)}
	return plan, nil
}

func (s *WorkspaceService) SubmitImport(ctx context.Context, id discovery.Identity, review ImportReview, approval ImportApproval) (sqlexec.Result, error) {
	var out sqlexec.Result
	s.mu.Lock()
	p, ok := s.imports[review.Ticket]
	delete(s.imports, review.Ticket)
	s.mu.Unlock()
	if !ok || id != p.identity || review != p.review || time.Now().After(p.expiry) || !approval.Confirmed {
		return out, errors.New("Import review expired or changed. Review the plan again.")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	in := p.request
	c, meta, err := s.importClient(ctx, id, in.Path, in.Action == "create", approval)
	if err != nil {
		return out, err
	}
	sql, err := discovery.ImportSQL(in, review.Ticket, meta.Execution.RowLimit)
	if err != nil || sql != review.SQL {
		return out, errors.New("Import settings changed. Review the plan again.")
	}
	version, err := s.checkImport(ctx, c, id, in)
	if err != nil {
		return out, err
	}
	if version != review.SourceVersion {
		return out, errors.New("The source changed during review. Inspect it again.")
	}
	warehouse, err := c.warehouses.GetById(ctx, in.WarehouseID)
	if err != nil {
		return out, errors.New(cleanErr(err))
	}
	if warehouse.Id != in.WarehouseID || warehouse.State != "RUNNING" && !approval.AllowStart {
		return out, errors.New("Review warehouse startup before running.")
	}
	if s.pool.connected(id.Profile, id.User) != c {
		return out, errors.New("Workspace disconnected.")
	}
	out = sqlexec.RunWithOptions(ctx, singleSubmission{c}, in.WarehouseID, sql, sqlexec.Options{RowLimit: meta.Execution.RowLimit})
	if out.Error != "" {
		out.Error = cleanErr(errors.New(out.Error))
	}
	return out, nil
}

func (s *WorkspaceService) VerifyImport(ctx context.Context, id discovery.Identity, l discovery.Location, ticket string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	if err := l.Validate(true); err != nil {
		return "", err
	}
	if ticket == "" || id.WorkspaceID == "" {
		return "", errors.New("Import reference missing.")
	}
	c, err := s.verifiedClient(ctx, id.Profile, id.User, id.WorkspaceID, "data")
	if err != nil {
		return "", err
	}
	t, err := c.tables.GetByFullName(ctx, l.FullName())
	if err != nil {
		if isMissing(err) {
			return "unseen", nil
		}
		return "", errors.New(cleanErr(err))
	}
	if t.Properties["dbxDesktop.importId"] != ticket {
		return "different", nil
	}
	return "verified", nil
}
