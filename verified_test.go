package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
)

func TestSessionIsolation(t *testing.T) {
	a, b := &apiClients{connectedUser: "alice"}, &apiClients{connectedUser: "bob"}
	pool := &clientPool{clients: map[string]*apiClients{"a": a, "b": b}}
	if pool.connected("a", "alice") != a || pool.connected("b", "alice") != nil || pool.connected("unknown", "alice") != nil {
		t.Fatal("incorrect session")
	}
	pool.drop("a")
	if pool.connected("a", "alice") != nil || pool.connected("b", "bob") != b {
		t.Fatal("disconnect crossed profiles")
	}
	s := &WorkspaceService{}
	if s.VerifyResource(context.Background(), "a", "alice", "", "jobs") == nil {
		t.Fatal("unknown scope accepted")
	}
}
func TestResultScopeCannotOverwriteSibling(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rows.csv")
	if err := writeResult(path, []byte("first"), "one", true); err != nil {
		t.Fatal(err)
	}
	if err := writeResult(path, []byte("second"), "two", true); err == nil {
		t.Fatal("overwrote companion")
	}
	for p, want := range map[string]string{path: "first", path + ".scope.txt": "one\n"} {
		data, err := os.ReadFile(p)
		if err != nil || string(data) != want {
			t.Fatal(string(data), err)
		}
	}
}

func TestConcurrentIdentityChecks(t *testing.T) {
	var g identityReads
	var n atomic.Int64
	gate := make(chan struct{})
	ready := make(chan struct{})
	check := func(ctx context.Context) error {
		if n.Add(1) == 1 {
			close(ready)
		}
		select {
		case <-gate:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	key := identityKey{"alice", "101"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 2)
	go func() { result <- g.do(ctx, key, check) }()
	<-ready
	go func() { result <- g.do(context.Background(), key, check) }()
	deadline := time.Now().Add(time.Second)
	for {
		g.mu.Lock()
		readers := g.active[key].readers
		g.mu.Unlock()
		if readers == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("requests did not coalesce")
		}
		runtime.Gosched()
	}
	cancel()
	if !errors.Is(<-result, context.Canceled) {
		t.Fatal("reader didn't cancel")
	}
	if err := g.do(context.Background(), identityKey{"alice", "202"}, func(context.Context) error { return errors.New("denied") }); err == nil {
		t.Fatal("shared check with a different workspace")
	}
	close(gate)
	if err := <-result; err != nil || n.Load() != 1 {
		t.Fatal(err, n.Load())
	}
	if err := g.do(context.Background(), key, check); err != nil || n.Load() != 2 {
		t.Fatal("cached a completed access probe")
	}
}
