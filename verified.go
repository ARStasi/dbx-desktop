package main

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/databricks/databricks-sdk-go/service/catalog"
	"github.com/databricks/databricks-sdk-go/service/iam"
)

// verifiedClient binds an action to the session the user reviewed. Never
// reconnect a disconnected profile or silently follow a changed config host.
func (s *WorkspaceService) verifiedClient(ctx context.Context, profile, user, workspaceID, view string) (*apiClients, error) {
	if profile == "" || user == "" {
		return nil, errors.New("connect the workspace and check your identity first")
	}
	p, err := s.profile(profile)
	if err != nil || p.IsAccount {
		return nil, errors.New("workspace profile is unavailable")
	}
	meta, err := s.store.Meta(profile)
	if err != nil {
		return nil, err
	}
	if slices.Contains(meta.Visibility.HiddenViews, view) {
		return nil, errors.New("this view is hidden in workspace settings")
	}
	c := s.pool.connected(profile, user)
	if c == nil || !strings.EqualFold(strings.TrimRight(c.api.Config.Host, "/"), strings.TrimRight(p.Host, "/")) {
		return nil, errors.New("workspace connection changed, reconnect before continuing")
	}
	err = c.checks.do(ctx, identityKey{user, workspaceID}, func(check context.Context) error {
		var (
			me     *iam.User
			meErr  error
			ms     *catalog.MetastoreAssignment
			msErr  error
			wg     sync.WaitGroup
		)
		wg.Add(1)
		go func() {
			defer wg.Done()
			me, meErr = c.me.Me(check, iam.MeRequest{})
		}()
		if workspaceID != "" {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ms, msErr = c.metastores.Current(check)
			}()
		}
		wg.Wait()
		if meErr != nil {
			return errors.New(cleanErr(meErr))
		}
		if me.UserName != user {
			return errors.New("signed-in identity changed, reconnect before continuing")
		}
		if workspaceID != "" {
			if msErr != nil || ms == nil || ms.WorkspaceId <= 0 || strconv.FormatInt(ms.WorkspaceId, 10) != workspaceID {
				return errors.New("cannot verify this workspace ID, check your connection")
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if s.pool.connected(profile, user) != c {
		return nil, errors.New("workspace disconnected during verification")
	}
	return c, nil
}

func (p *clientPool) connected(profile, user string) *apiClients {
	p.mu.RLock()
	defer p.mu.RUnlock()
	c := p.clients[profile]
	if c == nil || c.connectedUser != user || user == "" {
		return nil
	}
	return c
}

// VerifyResource prevents a deep link from following a reused profile name.
func (s *WorkspaceService) VerifyResource(ctx context.Context, profile, user, workspaceID, view string) error {
	if workspaceID == "" || (view != "jobs" && view != "data" && view != "insights") {
		return errors.New("resource has no verified workspace or destination")
	}
	_, err := s.verifiedClient(ctx, profile, user, workspaceID, view)
	return err
}

// Concurrent metadata pages share only a still-running identity probe on the
// exact same API client. No positive authorization decision is retained.
type identityKey struct{ user, workspace string }
type identityReads struct {
	mu     sync.Mutex
	active map[identityKey]*identityRead
}
type identityRead struct {
	done    chan struct{}
	cancel  context.CancelFunc
	readers int
	err     error
}

func (g *identityReads) do(ctx context.Context, key identityKey, read func(context.Context) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	g.mu.Lock()
	if g.active == nil {
		g.active = make(map[identityKey]*identityRead)
	}
	call := g.active[key]
	if call == nil {
		probe, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		call = &identityRead{done: make(chan struct{}), cancel: cancel}
		g.active[key] = call
		go func() {
			defer cancel()
			call.err = read(probe)
			g.mu.Lock()
			if g.active[key] == call {
				delete(g.active, key)
			}
			close(call.done)
			g.mu.Unlock()
		}()
	}
	call.readers++
	g.mu.Unlock()
	select {
	case <-call.done:
		return call.err
	case <-ctx.Done():
		g.mu.Lock()
		call.readers--
		if call.readers == 0 && g.active[key] == call {
			delete(g.active, key)
			call.cancel()
		}
		g.mu.Unlock()
		return ctx.Err()
	}
}
