package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// noRedirectClient shares a pooled HTTP/2 transport while refusing redirects.
var noRedirectClient = func() *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConnsPerHost = 16
	tr.ForceAttemptHTTP2 = true
	return &http.Client{
		Transport: tr,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}()

// drainAndClose reads up to 64 KiB before closing so HTTP/1.1 keep-alive
// connections can be returned cleanly to the pool.
func drainAndClose(body io.ReadCloser) {
	if body == nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(body, 64<<10))
	_ = body.Close()
}

// submitOnce bypasses SDK retries and refuses redirects. An interrupted
// upload, table creation or schema mutation requires reconciliation.
func submitOnce(ctx context.Context, c *apiClients, method, endpoint, mime string, body io.Reader, size int64) (*http.Response, error) {
	cfg := c.api.Config
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(cfg.Host, "/")+endpoint, body)
	if err != nil {
		return nil, errors.New("Invalid request.")
	}
	req.ContentLength = size
	req.Header.Set("Content-Type", mime)
	if cfg.WorkspaceID != "" {
		req.Header.Set("X-Databricks-Workspace-Id", cfg.WorkspaceID)
	}
	if err = cfg.Authenticate(req); err != nil {
		return nil, errors.New("Cannot authenticate this request.")
	}
	resp, err := noRedirectClient.Do(req)
	if err != nil {
		return nil, errors.New("Unknown outcome. Check the destination before trying again.")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		drainAndClose(resp.Body)
		if resp.StatusCode == 409 {
			return nil, errors.New("Destination already exists. No overwrite was requested.")
		}
		return nil, fmt.Errorf("Request returned HTTP %d. Check destination and permissions.", resp.StatusCode)
	}
	return resp, nil
}
