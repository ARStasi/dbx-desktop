package main

import (
	"context"
	"errors"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/databricks/databricks-sdk-go/apierr"
	"github.com/databricks/databricks-sdk-go/service/iam"
	"github.com/databricks/databricks-sdk-go/service/sql"

	"dbx-desktop/internal/access"
)

const (
	accessTimeout = 20 * time.Second
	// accessTTL is how long a check is reused. Grants change rarely, and
	// Recheck in the UI forces a fresh one.
	accessTTL = 15 * time.Minute
)

// Capabilities is what the signed-in user can do in one workspace. The UI
// shows only the features listed as available.
type Capabilities struct {
	Profile     string `json:"profile"`
	User        string `json:"user"`
	DisplayName string `json:"displayName"`
	// AuthError is set when the workspace could not be reached. Features are
	// then reported as available so nothing disappears on a network blip.
	AuthError string `json:"authError"`

	WorkspaceID  string   `json:"workspaceId"`
	Admin        bool     `json:"admin"`
	Groups       []string `json:"groups"`
	Entitlements []string `json:"entitlements"`

	UnityCatalog access.Level `json:"unityCatalog"`
	Metastore    string       `json:"metastore"`
	// Warehouses is how many SQL warehouses the user can see, or -1 when
	// the list could not be fetched.
	Warehouses int `json:"warehouses"`

	SystemTables []access.Table   `json:"systemTables"`
	Features     []access.Feature `json:"features"`
	CheckedAt    int64            `json:"checkedAt"`
}

// Has reports whether a feature is available.
func (c Capabilities) Has(id string) bool {
	for _, f := range c.Features {
		if f.ID == id {
			return f.Available
		}
	}
	return false
}

func (c Capabilities) table(name string) access.Level {
	for _, t := range c.SystemTables {
		if t.Name == name {
			return t.Access
		}
	}
	return access.Unknown
}

// AccessService works out which features each workspace's user can use.
type AccessService struct {
	pool *clientPool

	mu          sync.Mutex
	cache       map[string]Capabilities
	generations map[string]uint64
	// denied holds system tables a query proved unreadable, per profile.
	// They override a metadata check that said the table was readable.
	denied map[string]map[string]string
}

// NewAccessService shares the workspace service's clients.
func NewAccessService(ws *WorkspaceService) *AccessService {
	return &AccessService{pool: ws.pool, cache: map[string]Capabilities{}, denied: map[string]map[string]string{}}
}

// Capabilities returns what the user can do in a workspace. A recent result
// is reused unless refresh is set.
func (s *AccessService) Capabilities(profile string, refresh bool) (Capabilities, error) {
	s.mu.Lock()
	if s.generations == nil {
		s.generations = map[string]uint64{}
	}
	if c, ok := s.cache[profile]; ok && !refresh && time.Since(time.UnixMilli(c.CheckedAt)) < accessTTL && (s.pool == nil || s.pool.connected(profile, c.User) != nil) {
		s.mu.Unlock()
		return c, nil
	}
	s.generations[profile]++
	gen := s.generations[profile]
	if refresh {
		delete(s.cache, profile)
		delete(s.denied, profile)
	}
	s.mu.Unlock()

	c := s.check(profile)
	if c.AuthError == "" {
		s.mu.Lock()
		if s.generations[profile] == gen && (s.pool == nil || s.pool.connected(profile, c.User) != nil) {
			s.cache[profile] = c
		}
		s.mu.Unlock()
	}
	return c, nil
}

// markDenied records that a query showed the user cannot read tables, and
// re-evaluates features. It reports whether anything changed.
func (s *AccessService) markDenied(profile string, tables []string, reason string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.denied[profile] == nil {
		s.denied[profile] = map[string]string{}
	}
	for _, t := range tables {
		s.denied[profile][t] = reason
	}
	c, ok := s.cache[profile]
	if !ok {
		return len(tables) > 0
	}
	before := c.Features
	c = s.applyDenied(profile, c)
	s.cache[profile] = c
	return !sameFeatures(before, c.Features)
}

func sameFeatures(a, b []access.Feature) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// applyDenied overrides table checks with access failures seen in queries.
// It must be called with s.mu held.
func (s *AccessService) applyDenied(profile string, c Capabilities) Capabilities {
	tables := map[string]access.Table{}
	for _, t := range c.SystemTables {
		if reason, ok := s.denied[profile][t.Name]; ok {
			t.Access, t.Reason = access.No, reason
		}
		tables[t.Name] = t
	}
	c.SystemTables = make([]access.Table, 0, len(tables))
	for _, name := range access.SystemTables {
		c.SystemTables = append(c.SystemTables, tables[name])
	}
	c.Features = access.Evaluate(access.Facts{
		UnityCatalog:       c.UnityCatalog,
		UnityCatalogReason: ucReason(c.UnityCatalog),
		Warehouses:         c.Warehouses,
		Tables:             tables,
	})
	return c
}

func ucReason(l access.Level) string {
	if l == access.No {
		return "This workspace has no Unity Catalog metastore assigned."
	}
	return ""
}

func (s *AccessService) check(profile string) Capabilities {
	c := Capabilities{
		Profile:      profile,
		Groups:       []string{},
		Entitlements: []string{},
		UnityCatalog: access.Unknown,
		Warehouses:   -1,
		SystemTables: []access.Table{},
		CheckedAt:    time.Now().UnixMilli(),
	}
	unknown := func() Capabilities {
		tables := map[string]access.Table{}
		for _, t := range access.SystemTables {
			tbl := access.Table{Name: t, Access: access.Unknown, Reason: "Not checked."}
			tables[t] = tbl
			c.SystemTables = append(c.SystemTables, tbl)
		}
		c.Features = access.Evaluate(access.Facts{UnityCatalog: access.Unknown, Warehouses: -1, Tables: tables})
		return c
	}

	w, err := s.pool.get(profile)
	if err != nil {
		c.AuthError = cleanErr(err)
		return unknown()
	}
	ctx, cancel := context.WithTimeout(context.Background(), accessTimeout)
	defer cancel()

	me, err := w.me.Me(ctx, iam.MeRequest{})
	if err != nil {
		c.AuthError = cleanErr(err)
		return unknown()
	}
	c.User = me.UserName
	c.DisplayName = me.DisplayName
	for _, g := range me.Groups {
		c.Groups = append(c.Groups, g.Display)
		if g.Display == "admins" {
			c.Admin = true
		}
	}
	for _, e := range me.Entitlements {
		c.Entitlements = append(c.Entitlements, e.Value)
	}
	sort.Strings(c.Groups)
	sort.Strings(c.Entitlements)

	tables := map[string]access.Table{}
	var mu sync.Mutex
	var wg sync.WaitGroup

	wg.Add(2)
	go func() {
		defer wg.Done()
		list, err := w.warehouses.ListAll(ctx, sql.ListWarehousesRequest{})
		mu.Lock()
		defer mu.Unlock()
		if err == nil {
			c.Warehouses = len(list)
		}
	}()
	go func() {
		defer wg.Done()
		m, err := w.metastores.Current(ctx)
		mu.Lock()
		switch {
		case err == nil:
			c.UnityCatalog = access.Yes
			c.Metastore = m.MetastoreId
			if m.WorkspaceId != 0 {
				c.WorkspaceID = strconv.FormatInt(m.WorkspaceId, 10)
			}
		case isNoMetastore(err):
			c.UnityCatalog = access.No
		}
		mu.Unlock()
		if err != nil {
			return
		}
		// System tables only exist with Unity Catalog.
		var tw sync.WaitGroup
		for _, name := range access.SystemTables {
			tw.Add(1)
			go func(name string) {
				defer tw.Done()
				info, err := w.tables.GetByFullName(ctx, name)
				t := access.ClassifyProbe(name, err == nil && info.BrowseOnly, err)
				mu.Lock()
				tables[name] = t
				mu.Unlock()
			}(name)
		}
		tw.Wait()
	}()
	wg.Wait()

	if c.UnityCatalog == access.No {
		for _, name := range access.SystemTables {
			tables[name] = access.Table{Name: name, Access: access.No, Reason: "System tables need Unity Catalog."}
		}
	}
	for _, name := range access.SystemTables {
		t, ok := tables[name]
		if !ok {
			t = access.Table{Name: name, Access: access.Unknown, Reason: "Could not check."}
		}
		c.SystemTables = append(c.SystemTables, t)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	return s.applyDenied(profile, c)
}

// isNoMetastore reports whether a metastore lookup failed because none is
// assigned, rather than for a transient reason.
func isNoMetastore(err error) bool {
	if errors.Is(err, apierr.ErrNotFound) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "no metastore") || strings.Contains(msg, "metastore_does_not_exist") ||
		strings.Contains(msg, "not assigned")
}
