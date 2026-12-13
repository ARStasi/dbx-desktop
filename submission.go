package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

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
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New("Unknown outcome. Check the destination before trying again.")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		resp.Body.Close()
		if resp.StatusCode == 409 {
			return nil, errors.New("Destination already exists. No overwrite was requested.")
		}
		return nil, fmt.Errorf("Request returned HTTP %d. Check destination and permissions.", resp.StatusCode)
	}
	return resp, nil
}
