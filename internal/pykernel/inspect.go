package pykernel

import (
	"context"
	"encoding/json"
	"errors"
)

// Variable carries metadata only. The kernel never evaluates user expressions
// or renders values when taking this snapshot.
type Variable struct {
	Name   string   `json:"name"`
	Type   string   `json:"type"`
	Schema []string `json:"schema"`
}

// Inspect only uses a live, idle process with the expected principal.
func (p *Pool) Inspect(ctx context.Context, key, spec string) ([]Variable, error) {
	p.mu.Lock()
	e := p.m[key]
	p.mu.Unlock()
	unavailable := errors.New("no live session for this identity, run a cell first")
	if e == nil {
		return nil, unavailable
	}
	select {
	case <-e.turn:
		defer func() { e.turn <- struct{}{} }()
	default:
		return nil, errors.New("wait for the running cell to finish")
	}
	k := e.kernel
	if e.closed || e.spec != spec || k == nil || !k.Alive() {
		return nil, unavailable
	}
	id := k.nextID.Add(1)
	if err := k.send(map[string]any{"id": id, "op": "inspect"}); err != nil {
		return nil, ErrGone
	}
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-k.exited:
			return nil, ErrGone
		case line := <-k.lines:
			var response struct {
				ID        int64
				Variables []Variable
			}
			if json.Unmarshal(line, &response) != nil || response.ID != id {
				continue
			}
			if response.Variables == nil {
				return nil, errors.New("the session could not provide a snapshot")
			}
			return response.Variables, nil
		}
	}
}
