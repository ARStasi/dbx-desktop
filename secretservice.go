package main

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/databricks/databricks-sdk-go/apierr"
	"github.com/databricks/databricks-sdk-go/common/types/fieldmask"
	sdktime "github.com/databricks/databricks-sdk-go/common/types/time"
	"github.com/databricks/databricks-sdk-go/service/catalog"
	"github.com/databricks/databricks-sdk-go/service/iam"

	"dbx-desktop/internal/secrets"
	"dbx-desktop/internal/settings"
)

const secretTimeout = 20 * time.Second

// SecretState is the initial non-secret navigation state for the Secrets view.
type SecretState struct {
	DefaultCatalog string                     `json:"defaultCatalog"`
	DefaultSchema  string                     `json:"defaultSchema"`
	PinnedSchemas  []settings.CatalogFavorite `json:"pinnedSchemas"`
	CatalogPrefs   settings.CatalogPrefs      `json:"catalogPrefs"`
}

// SecretSummary describes metadata for one Unity Catalog secret.
// It NEVER carries the secret value.
type SecretSummary struct {
	Name           string `json:"name"`
	Catalog        string `json:"catalog"`
	Schema         string `json:"schema"`
	FullName       string `json:"fullName"`
	Comment        string `json:"comment"`
	Owner          string `json:"owner"`
	EffectiveOwner string `json:"effectiveOwner"`
	CreatedBy      string `json:"createdBy"`
	UpdatedBy      string `json:"updatedBy"`
	CreateTime     int64  `json:"createTime"`
	UpdateTime     int64  `json:"updateTime"`
	ExpireTime     int64  `json:"expireTime"`
}

// CreateSecretInput holds fields for creating a new Unity Catalog secret and
// optionally sharing it with a corporate user, group, or service principal.
type CreateSecretInput struct {
	Catalog          string   `json:"catalog"`
	Schema           string   `json:"schema"`
	Name             string   `json:"name"`
	Value            string   `json:"value"`
	Comment          string   `json:"comment"`
	ExpireTime       int64    `json:"expireTime"` // Unix ms; 0 means no expiry
	SharePrincipal   string   `json:"sharePrincipal"`
	SharePrivileges  []string `json:"sharePrivileges"`
	IncludeParentUse bool     `json:"includeParentUse"`
}

// CreateSecretResult returns the created secret metadata and any non-fatal
// sharing warnings (for example when the user can create the secret but cannot
// grant USE CATALOG on the parent catalog).
type CreateSecretResult struct {
	Secret        SecretSummary `json:"secret"`
	ShareApplied  bool          `json:"shareApplied"`
	ShareWarnings []string      `json:"shareWarnings"`
	GrantSQL      string        `json:"grantSql"`
}

// UpdateSecretInput updates a secret's value (rotation), comment, owner, or expiry.
type UpdateSecretInput struct {
	FullName      string `json:"fullName"`
	UpdateValue   bool   `json:"updateValue"`
	Value         string `json:"value"`
	UpdateComment bool   `json:"updateComment"`
	Comment       string `json:"comment"`
	UpdateOwner   bool   `json:"updateOwner"`
	Owner         string `json:"owner"`
	UpdateExpiry  bool   `json:"updateExpiry"`
	ExpireTime    int64  `json:"expireTime"` // Unix ms; 0 clears expiry when UpdateExpiry is true
}

// SecretGrantEntry describes one privilege granted directly or via inheritance.
type SecretGrantEntry struct {
	Principal         string `json:"principal"`
	Privilege         string `json:"privilege"`
	Inherited         bool   `json:"inherited"`
	InheritedFromType string `json:"inheritedFromType"`
	InheritedFromName string `json:"inheritedFromName"`
}

// SecretPermissions lists direct and effective UC grants on a secret or schema.
type SecretPermissions struct {
	SecurableType string             `json:"securableType"`
	FullName      string             `json:"fullName"`
	Direct        []SecretGrantEntry `json:"direct"`
	Effective     []SecretGrantEntry `json:"effective"`
	GrantSQL      string             `json:"grantSql"`
	Error         string             `json:"error,omitempty"`
}

// ShareSecretInput grants access to a secret (or schema) for a teammate or group.
type ShareSecretInput struct {
	Catalog          string   `json:"catalog"`
	Schema           string   `json:"schema"`
	Name             string   `json:"name"` // Empty means share at the schema level
	Principal        string   `json:"principal"`
	Privileges       []string `json:"privileges"`
	IncludeParentUse bool     `json:"includeParentUse"`
}

// ShareSecretResult summarizes what grants succeeded and any parent grants that
// need an admin (with ready-to-copy SQL).
type ShareSecretResult struct {
	Applied     []string          `json:"applied"`
	Warnings    []string          `json:"warnings"`
	GrantSQL    string            `json:"grantSql"`
	Permissions SecretPermissions `json:"permissions"`
}

// PrincipalOption is a user, group, or service principal suggested when sharing.
type PrincipalOption struct {
	Name        string `json:"name"`        // Principal identifier used in UC GRANTs
	DisplayName string `json:"displayName"` // Human-friendly display label
	Kind        string `json:"kind"`        // "group" | "user" | "service_principal"
}

// PrincipalSearchResult returns directory suggestions when SCIM listing is permitted.
type PrincipalSearchResult struct {
	Items      []PrincipalOption `json:"items"`
	Searchable bool              `json:"searchable"`
	Note       string            `json:"note,omitempty"`
}

// ProjectSecretStatus reports whether a project manifest secret exists and is
// accessible in the active stage workspace.
type ProjectSecretStatus struct {
	Entry   secrets.ResolvedEntry `json:"entry"`
	Status  string                `json:"status"` // "ready" | "missing" | "denied" | "unresolved" | "error"
	Detail  string                `json:"detail"`
	Summary *SecretSummary        `json:"summary,omitempty"`
}

// LocalSecretSnippets holds copyable zero-.env loaders for local code and shells.
type LocalSecretSnippets struct {
	Python     string `json:"python"`
	Bash       string `json:"bash"`
	PowerShell string `json:"powerShell"`
}

// SecretService manages Unity Catalog secrets, UC permissions for corporate
// sharing, and Git-safe project secret manifests. It never stores secret values.
type SecretService struct {
	pool  *clientPool
	store *settings.Store
}

// NewSecretService shares the workspace service's API clients and settings store.
func NewSecretService(ws *WorkspaceService) *SecretService {
	return &SecretService{pool: ws.pool, store: ws.store}
}

func summarizeSecret(s *catalog.Secret) SecretSummary {
	if s == nil {
		return SecretSummary{}
	}
	full := s.FullName
	if full == "" && s.CatalogName != "" && s.SchemaName != "" && s.Name != "" {
		full = s.CatalogName + "." + s.SchemaName + "." + s.Name
	}
	out := SecretSummary{
		Name:           s.Name,
		Catalog:        s.CatalogName,
		Schema:         s.SchemaName,
		FullName:       full,
		Comment:        s.Comment,
		Owner:          s.Owner,
		EffectiveOwner: s.EffectiveOwner,
		CreatedBy:      s.CreatedBy,
		UpdatedBy:      s.UpdatedBy,
	}
	if t := s.CreateTime.AsTime(); !t.IsZero() {
		out.CreateTime = t.UnixMilli()
	}
	if t := s.UpdateTime.AsTime(); !t.IsZero() {
		out.UpdateTime = t.UnixMilli()
	}
	if t := s.ExpireTime.AsTime(); !t.IsZero() {
		out.ExpireTime = t.UnixMilli()
	}
	return out
}

// State returns saved non-secret defaults (default catalog/schema and pinned schemas).
func (s *SecretService) State(profile string) (SecretState, error) {
	prefs, err := s.store.Secrets(profile)
	if err != nil {
		return SecretState{}, err
	}
	catPrefs, _ := s.store.Catalogs(profile)
	meta, _ := s.store.Meta(profile)
	defCat := prefs.DefaultCatalog
	defSch := prefs.DefaultSchema
	if defCat == "" {
		defCat = meta.Execution.DefaultCatalog
	}
	if defSch == "" && defCat != "" && defCat == meta.Execution.DefaultCatalog {
		defSch = meta.Execution.DefaultSchema
	}
	pinned := prefs.PinnedSchemas
	if pinned == nil {
		pinned = []settings.CatalogFavorite{}
	}
	return SecretState{
		DefaultCatalog: defCat,
		DefaultSchema:  defSch,
		PinnedSchemas:  pinned,
		CatalogPrefs:   catPrefs,
	}, nil
}

// SaveDefaultLocation stores the preferred catalog and schema for creating and
// browsing secrets in a workspace.
func (s *SecretService) SaveDefaultLocation(profile, catalogName, schemaName string) (settings.SecretsPrefs, error) {
	prefs, err := s.store.Secrets(profile)
	if err != nil {
		return settings.SecretsPrefs{}, err
	}
	prefs.DefaultCatalog = strings.TrimSpace(catalogName)
	prefs.DefaultSchema = strings.TrimSpace(schemaName)
	if err := s.store.SetSecrets(profile, prefs); err != nil {
		return settings.SecretsPrefs{}, err
	}
	return prefs, nil
}

// TogglePinSchema pins or unpins a catalog.schema in the Secrets sidebar.
func (s *SecretService) TogglePinSchema(profile, catalogName, schemaName string) (settings.SecretsPrefs, error) {
	c := strings.TrimSpace(catalogName)
	sch := strings.TrimSpace(schemaName)
	if c == "" || sch == "" {
		return settings.SecretsPrefs{}, errors.New("catalog and schema are required")
	}
	prefs, err := s.store.Secrets(profile)
	if err != nil {
		return settings.SecretsPrefs{}, err
	}
	found := false
	next := make([]settings.CatalogFavorite, 0, len(prefs.PinnedSchemas)+1)
	for _, f := range prefs.PinnedSchemas {
		if f.Catalog == c && f.Schema == sch {
			found = true
			continue
		}
		next = append(next, f)
	}
	if !found {
		next = append(next, settings.CatalogFavorite{Catalog: c, Schema: sch})
	}
	sort.Slice(next, func(i, j int) bool {
		if !strings.EqualFold(next[i].Catalog, next[j].Catalog) {
			return strings.ToLower(next[i].Catalog) < strings.ToLower(next[j].Catalog)
		}
		return strings.ToLower(next[i].Schema) < strings.ToLower(next[j].Schema)
	})
	prefs.PinnedSchemas = next
	if err := s.store.SetSecrets(profile, prefs); err != nil {
		return settings.SecretsPrefs{}, err
	}
	return prefs, nil
}

// ListSecrets returns metadata for all Unity Catalog secrets in catalog.schema.
// Values are never fetched or returned by ListSecrets.
func (s *SecretService) ListSecrets(profile, catalogName, schemaName string) ([]SecretSummary, error) {
	c := strings.TrimSpace(catalogName)
	sch := strings.TrimSpace(schemaName)
	if err := secrets.ValidatePart("catalog", c); err != nil {
		return nil, err
	}
	if err := secrets.ValidatePart("schema", sch); err != nil {
		return nil, err
	}
	w, err := s.pool.get(profile)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	list, err := w.secretsUC.ListSecretsAll(ctx, catalog.ListSecretsRequest{
		CatalogName: c,
		SchemaName:  sch,
	})
	if err != nil {
		return nil, formatSecretErr(err)
	}
	out := make([]SecretSummary, 0, len(list))
	for i := range list {
		out = append(out, summarizeSecret(&list[i]))
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// GetSecret fetches metadata for one UC secret without its value.
func (s *SecretService) GetSecret(profile, fullName string) (SecretSummary, error) {
	if _, _, _, err := secrets.SplitFullName(fullName); err != nil {
		return SecretSummary{}, err
	}
	w, err := s.pool.get(profile)
	if err != nil {
		return SecretSummary{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	sec, err := w.secretsUC.GetSecret(ctx, catalog.GetSecretRequest{
		FullName:     strings.TrimSpace(fullName),
		IncludeValue: false,
	})
	if err != nil {
		return SecretSummary{}, formatSecretErr(err)
	}
	return summarizeSecret(sec), nil
}

// RevealSecret retrieves the decrypted secret value on explicit user request.
// Requires the Unity Catalog READ_SECRET privilege. The value is never logged or persisted.
func (s *SecretService) RevealSecret(profile, fullName string) (string, error) {
	if _, _, _, err := secrets.SplitFullName(fullName); err != nil {
		return "", err
	}
	w, err := s.pool.get(profile)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	sec, err := w.secretsUC.GetSecret(ctx, catalog.GetSecretRequest{
		FullName:     strings.TrimSpace(fullName),
		IncludeValue: true,
	})
	if err != nil {
		return "", formatSecretErr(err)
	}
	return sec.EffectiveValue, nil
}

// CreateSecret creates a new Unity Catalog secret and optionally grants access
// to a teammate or corporate group in the same step.
func (s *SecretService) CreateSecret(profile string, req CreateSecretInput) (CreateSecretResult, error) {
	full, err := secrets.FullName(req.Catalog, req.Schema, req.Name)
	if err != nil {
		return CreateSecretResult{}, err
	}
	if req.Value == "" {
		return CreateSecretResult{}, errors.New("secret value cannot be empty")
	}
	w, err := s.pool.get(profile)
	if err != nil {
		return CreateSecretResult{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	payload := catalog.Secret{
		CatalogName: strings.TrimSpace(req.Catalog),
		SchemaName:  strings.TrimSpace(req.Schema),
		Name:        strings.TrimSpace(req.Name),
		Value:       req.Value,
		Comment:     strings.TrimSpace(req.Comment),
	}
	if req.ExpireTime > 0 {
		payload.ExpireTime = sdktime.New(time.UnixMilli(req.ExpireTime).UTC())
	}
	created, err := w.secretsUC.CreateSecret(ctx, catalog.CreateSecretRequest{
		Secret: payload,
	})
	if err != nil {
		return CreateSecretResult{}, formatSecretErr(err)
	}

	// Remember this catalog.schema as default if the user has not chosen one yet.
	if prefs, err := s.store.Secrets(profile); err == nil && prefs.DefaultCatalog == "" {
		prefs.DefaultCatalog = payload.CatalogName
		prefs.DefaultSchema = payload.SchemaName
		_ = s.store.SetSecrets(profile, prefs)
	}

	res := CreateSecretResult{
		Secret:        summarizeSecret(created),
		ShareWarnings: []string{},
	}
	if res.Secret.FullName == "" {
		res.Secret.FullName = full
	}

	principal := strings.TrimSpace(req.SharePrincipal)
	if principal != "" {
		privs := req.SharePrivileges
		if len(privs) == 0 {
			privs = []string{secrets.PrivReadSecret}
		}
		shareRes, shareErr := s.ShareWithPrincipal(profile, ShareSecretInput{
			Catalog:          payload.CatalogName,
			Schema:           payload.SchemaName,
			Name:             payload.Name,
			Principal:        principal,
			Privileges:       privs,
			IncludeParentUse: req.IncludeParentUse,
		})
		res.GrantSQL = shareRes.GrantSQL
		if shareErr != nil {
			res.ShareWarnings = append(res.ShareWarnings, "Secret created, but sharing failed: "+cleanErr(shareErr))
		} else {
			res.ShareApplied = len(shareRes.Applied) > 0
			res.ShareWarnings = append(res.ShareWarnings, shareRes.Warnings...)
		}
	}
	return res, nil
}

// UpdateSecret rotates a secret's value or updates its comment, owner, or expiration time.
func (s *SecretService) UpdateSecret(profile string, req UpdateSecretInput) (SecretSummary, error) {
	cat, sch, name, err := secrets.SplitFullName(req.FullName)
	if err != nil {
		return SecretSummary{}, err
	}
	var paths []string
	sec := catalog.Secret{
		CatalogName: cat,
		SchemaName:  sch,
		Name:        name,
	}
	if req.UpdateValue {
		if req.Value == "" {
			return SecretSummary{}, errors.New("new secret value cannot be empty")
		}
		sec.Value = req.Value
		paths = append(paths, "value")
	}
	if req.UpdateComment {
		sec.Comment = strings.TrimSpace(req.Comment)
		sec.ForceSendFields = append(sec.ForceSendFields, "Comment")
		paths = append(paths, "comment")
	}
	if req.UpdateOwner {
		owner := strings.TrimSpace(req.Owner)
		if owner == "" {
			return SecretSummary{}, errors.New("owner cannot be empty")
		}
		sec.Owner = owner
		paths = append(paths, "owner")
	}
	if req.UpdateExpiry {
		if req.ExpireTime > 0 {
			sec.ExpireTime = sdktime.New(time.UnixMilli(req.ExpireTime).UTC())
		}
		paths = append(paths, "expire_time")
	}
	if len(paths) == 0 {
		return SecretSummary{}, errors.New("nothing to update")
	}

	w, err := s.pool.get(profile)
	if err != nil {
		return SecretSummary{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	updated, err := w.secretsUC.UpdateSecret(ctx, catalog.UpdateSecretRequest{
		FullName:   cat + "." + sch + "." + name,
		Secret:     sec,
		UpdateMask: fieldmask.FieldMask{Paths: paths},
	})
	if err != nil {
		return SecretSummary{}, formatSecretErr(err)
	}
	return summarizeSecret(updated), nil
}

// DeleteSecret removes a Unity Catalog secret by its three-level name.
func (s *SecretService) DeleteSecret(profile, fullName string) error {
	if _, _, _, err := secrets.SplitFullName(fullName); err != nil {
		return err
	}
	w, err := s.pool.get(profile)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	if err := w.secretsUC.DeleteSecret(ctx, catalog.DeleteSecretRequest{
		FullName: strings.TrimSpace(fullName),
	}); err != nil {
		return formatSecretErr(err)
	}
	return nil
}

// GetPermissions returns direct and inherited (effective) Unity Catalog grants
// on a secret ("secret") or schema ("schema").
func (s *SecretService) GetPermissions(profile, securableType, fullName string) (SecretPermissions, error) {
	secType := strings.ToLower(strings.TrimSpace(securableType))
	if secType == "" {
		secType = "secret"
	}
	full := strings.TrimSpace(fullName)
	out := SecretPermissions{
		SecurableType: secType,
		FullName:      full,
		Direct:        []SecretGrantEntry{},
		Effective:     []SecretGrantEntry{},
	}
	if parts := strings.Split(full, "."); len(parts) == 3 {
		out.GrantSQL = secrets.SQLGrantStatements(parts[0], parts[1], parts[2], "", []string{secrets.PrivReadSecret}, true)
	} else if len(parts) == 2 {
		out.GrantSQL = secrets.SQLGrantStatements(parts[0], parts[1], "", "", []string{secrets.PrivReadSecret, secrets.PrivCreateSecret}, true)
	}

	w, err := s.pool.get(profile)
	if err != nil {
		return out, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	var (
		directResp *catalog.GetPermissionsResponse
		directErr  error
		effResp    *catalog.EffectivePermissionsList
		effErr     error
		wg         sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		directResp, directErr = w.grants.Get(ctx, catalog.GetGrantRequest{
			SecurableType: secType,
			FullName:      full,
		})
	}()
	go func() {
		defer wg.Done()
		effResp, effErr = w.grants.GetEffective(ctx, catalog.GetEffectiveRequest{
			SecurableType: secType,
			FullName:      full,
		})
	}()
	wg.Wait()

	if directErr == nil && directResp != nil {
		for _, a := range directResp.PrivilegeAssignments {
			for _, p := range a.Privileges {
				out.Direct = append(out.Direct, SecretGrantEntry{
					Principal: a.Principal,
					Privilege: string(p),
				})
			}
		}
	}

	if effErr == nil && effResp != nil {
		for _, a := range effResp.PrivilegeAssignments {
			for _, p := range a.Privileges {
				out.Effective = append(out.Effective, SecretGrantEntry{
					Principal:         a.Principal,
					Privilege:         string(p.Privilege),
					Inherited:         p.InheritedFromName != "",
					InheritedFromType: string(p.InheritedFromType),
					InheritedFromName: p.InheritedFromName,
				})
			}
		}
	}

	sortGrants(out.Direct)
	sortGrants(out.Effective)

	if directErr != nil && effErr != nil {
		out.Error = formatSecretErr(directErr).Error()
	}
	return out, nil
}

func sortGrants(entries []SecretGrantEntry) {
	sort.Slice(entries, func(i, j int) bool {
		if !strings.EqualFold(entries[i].Principal, entries[j].Principal) {
			return strings.ToLower(entries[i].Principal) < strings.ToLower(entries[j].Principal)
		}
		if entries[i].Inherited != entries[j].Inherited {
			return !entries[i].Inherited
		}
		return entries[i].Privilege < entries[j].Privilege
	})
}

// UpdatePermissions adds or removes Unity Catalog privileges for one principal
// on a secret, schema, or catalog.
func (s *SecretService) UpdatePermissions(profile, securableType, fullName, principal string, add, remove []string) (SecretPermissions, error) {
	secType := strings.ToLower(strings.TrimSpace(securableType))
	if secType == "" {
		secType = "secret"
	}
	full := strings.TrimSpace(fullName)
	p := strings.TrimSpace(principal)
	if full == "" || p == "" {
		return SecretPermissions{}, errors.New("securable name and principal are required")
	}
	addPrivs := toCatalogPrivileges(add)
	remPrivs := toCatalogPrivileges(remove)
	if len(addPrivs) == 0 && len(remPrivs) == 0 {
		return s.GetPermissions(profile, secType, full)
	}

	w, err := s.pool.get(profile)
	if err != nil {
		return SecretPermissions{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	_, err = w.grants.Update(ctx, catalog.UpdatePermissions{
		SecurableType: secType,
		FullName:      full,
		Changes: []catalog.PermissionsChange{
			{
				Principal: p,
				Add:       addPrivs,
				Remove:    remPrivs,
			},
		},
	})
	if err != nil {
		return SecretPermissions{}, formatSecretErr(err)
	}
	return s.GetPermissions(profile, secType, full)
}

// ShareWithPrincipal grants secret (or schema) privileges to a teammate, group,
// or service principal. When IncludeParentUse is true, it also attempts to grant
// USE_CATALOG on the parent catalog and USE_SCHEMA on the parent schema, turning
// parent permission errors into actionable warnings with copyable GRANT SQL.
func (s *SecretService) ShareWithPrincipal(profile string, req ShareSecretInput) (ShareSecretResult, error) {
	c := strings.TrimSpace(req.Catalog)
	sch := strings.TrimSpace(req.Schema)
	name := strings.TrimSpace(req.Name)
	principal := strings.TrimSpace(req.Principal)
	if err := secrets.ValidatePart("catalog", c); err != nil {
		return ShareSecretResult{}, err
	}
	if err := secrets.ValidatePart("schema", sch); err != nil {
		return ShareSecretResult{}, err
	}
	if name != "" {
		if err := secrets.ValidatePart("secret", name); err != nil {
			return ShareSecretResult{}, err
		}
	}
	if principal == "" {
		return ShareSecretResult{}, errors.New("enter a user email, group name, or service principal ID")
	}
	privs := req.Privileges
	if len(privs) == 0 {
		privs = []string{secrets.PrivReadSecret}
	}

	res := ShareSecretResult{
		Applied:  []string{},
		Warnings: []string{},
		GrantSQL: secrets.SQLGrantStatements(c, sch, name, principal, privs, req.IncludeParentUse),
	}

	w, err := s.pool.get(profile)
	if err != nil {
		return res, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	targetType := "secret"
	targetName := c + "." + sch + "." + name
	if name == "" {
		targetType = "schema"
		targetName = c + "." + sch
	}

	// Primary grant on the secret or schema.
	_, err = w.grants.Update(ctx, catalog.UpdatePermissions{
		SecurableType: targetType,
		FullName:      targetName,
		Changes: []catalog.PermissionsChange{
			{
				Principal: principal,
				Add:       toCatalogPrivileges(privs),
			},
		},
	})
	if err != nil {
		return res, formatSecretErr(err)
	}
	res.Applied = append(res.Applied, fmt.Sprintf("Granted %s on %s %s to %s", strings.Join(privs, ", "), targetType, targetName, principal))

	// Optional parent container USE grants so teammates can traverse to the secret.
	if req.IncludeParentUse {
		var catErr, schErr error
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, catErr = w.grants.Update(ctx, catalog.UpdatePermissions{
				SecurableType: "catalog",
				FullName:      c,
				Changes: []catalog.PermissionsChange{
					{Principal: principal, Add: []catalog.Privilege{catalog.PrivilegeUseCatalog}},
				},
			})
		}()
		go func() {
			defer wg.Done()
			_, schErr = w.grants.Update(ctx, catalog.UpdatePermissions{
				SecurableType: "schema",
				FullName:      c + "." + sch,
				Changes: []catalog.PermissionsChange{
					{Principal: principal, Add: []catalog.Privilege{catalog.PrivilegeUseSchema}},
				},
			})
		}()
		wg.Wait()
		if catErr != nil {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Could not grant USE_CATALOG on %s (%s). If %s already has catalog access, no action is needed; otherwise ask a catalog admin to run the SQL below.", c, cleanErr(catErr), principal))
		} else {
			res.Applied = append(res.Applied, fmt.Sprintf("Granted USE_CATALOG on catalog %s", c))
		}
		if schErr != nil {
			res.Warnings = append(res.Warnings, fmt.Sprintf("Could not grant USE_SCHEMA on %s.%s (%s). Ask a schema owner to run the SQL below if needed.", c, sch, cleanErr(schErr)))
		} else {
			res.Applied = append(res.Applied, fmt.Sprintf("Granted USE_SCHEMA on schema %s.%s", c, sch))
		}
	}

	perms, _ := s.GetPermissions(profile, targetType, targetName)
	res.Permissions = perms
	return res, nil
}

// SearchPrincipals suggests corporate groups, users, and service principals from
// the workspace directory. If the user lacks SCIM listing permissions, it returns
// searchable=false so the UI cleanly accepts any typed principal name.
func (s *SecretService) SearchPrincipals(profile, query string) (PrincipalSearchResult, error) {
	w, err := s.pool.get(profile)
	if err != nil {
		return PrincipalSearchResult{Items: []PrincipalOption{}}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	q := strings.TrimSpace(query)
	esc := strings.ReplaceAll(q, `"`, `\"`)

	var (
		mu         sync.Mutex
		wg         sync.WaitGroup
		items      []PrincipalOption
		anySuccess bool
	)

	wg.Add(3)
	// Groups
	go func() {
		defer wg.Done()
		req := iam.ListGroupsRequest{Attributes: "displayName", Count: 25}
		if esc != "" {
			req.Filter = fmt.Sprintf(`displayName co "%s"`, esc)
		}
		it := w.groups.List(ctx, req)
		var found []PrincipalOption
		ok := false
		for len(found) < 25 && it.HasNext(ctx) {
			g, err := it.Next(ctx)
			if err != nil {
				break
			}
			ok = true
			if g.DisplayName == "" {
				continue
			}
			found = append(found, PrincipalOption{
				Name:        g.DisplayName,
				DisplayName: g.DisplayName,
				Kind:        "group",
			})
		}
		if ok {
			mu.Lock()
			anySuccess = true
			items = append(items, found...)
			mu.Unlock()
		}
	}()

	// Users
	go func() {
		defer wg.Done()
		req := iam.ListUsersRequest{Attributes: "userName,displayName", Count: 25}
		if esc != "" {
			req.Filter = fmt.Sprintf(`userName co "%s" or displayName co "%s"`, esc, esc)
		}
		it := w.users.List(ctx, req)
		var found []PrincipalOption
		ok := false
		for len(found) < 25 && it.HasNext(ctx) {
			u, err := it.Next(ctx)
			if err != nil {
				break
			}
			ok = true
			if u.UserName == "" {
				continue
			}
			label := u.DisplayName
			if label == "" {
				label = u.UserName
			}
			found = append(found, PrincipalOption{
				Name:        u.UserName,
				DisplayName: label,
				Kind:        "user",
			})
		}
		if ok {
			mu.Lock()
			anySuccess = true
			items = append(items, found...)
			mu.Unlock()
		}
	}()

	// Service Principals
	go func() {
		defer wg.Done()
		req := iam.ListServicePrincipalsRequest{Attributes: "applicationId,displayName", Count: 20}
		if esc != "" {
			req.Filter = fmt.Sprintf(`displayName co "%s" or applicationId co "%s"`, esc, esc)
		}
		it := w.servicePrincipals.List(ctx, req)
		var found []PrincipalOption
		ok := false
		for len(found) < 20 && it.HasNext(ctx) {
			sp, err := it.Next(ctx)
			if err != nil {
				break
			}
			ok = true
			if sp.ApplicationId == "" {
				continue
			}
			label := sp.DisplayName
			if label == "" {
				label = sp.ApplicationId
			}
			found = append(found, PrincipalOption{
				Name:        sp.ApplicationId,
				DisplayName: label,
				Kind:        "service_principal",
			})
		}
		if ok {
			mu.Lock()
			anySuccess = true
			items = append(items, found...)
			mu.Unlock()
		}
	}()

	wg.Wait()

	// Deduplicate and sort groups first, then users, then service principals.
	rank := map[string]int{"group": 0, "user": 1, "service_principal": 2}
	seen := map[string]bool{}
	dedup := make([]PrincipalOption, 0, len(items))
	for _, it := range items {
		k := it.Kind + ":" + strings.ToLower(it.Name)
		if seen[k] {
			continue
		}
		seen[k] = true
		dedup = append(dedup, it)
	}
	sort.Slice(dedup, func(i, j int) bool {
		if rank[dedup[i].Kind] != rank[dedup[j].Kind] {
			return rank[dedup[i].Kind] < rank[dedup[j].Kind]
		}
		return strings.ToLower(dedup[i].Name) < strings.ToLower(dedup[j].Name)
	})
	if len(dedup) > 40 {
		dedup = dedup[:40]
	}

	res := PrincipalSearchResult{
		Items:      dedup,
		Searchable: anySuccess,
	}
	if !anySuccess {
		res.Note = "Directory lookup is unavailable for your role. Type any user email, account group name, or service principal ID directly."
	}
	return res, nil
}

// ProjectSecrets loads .dbx-desktop/secrets.json from a project and resolves
// stage variables like ${var.catalog} and ${var.schema}.
func (s *SecretService) ProjectSecrets(projectPath string, vars map[string]string) ([]secrets.ResolvedEntry, error) {
	m, err := secrets.LoadManifest(projectPath)
	if err != nil {
		return nil, err
	}
	return secrets.ResolveManifest(m, vars), nil
}

// SaveProjectSecrets writes .dbx-desktop/secrets.json (references only, never
// values) and returns the resolved entries for the active stage.
func (s *SecretService) SaveProjectSecrets(projectPath string, entries []secrets.ManifestEntry, vars map[string]string) ([]secrets.ResolvedEntry, error) {
	m, err := secrets.SaveManifest(projectPath, entries)
	if err != nil {
		return nil, err
	}
	return secrets.ResolveManifest(m, vars), nil
}

// CheckProjectSecrets checks each declared secret in .dbx-desktop/secrets.json
// against the active stage workspace so teammates immediately see which secrets
// are ready, missing, or need UC READ_SECRET access.
func (s *SecretService) CheckProjectSecrets(profile, projectPath string, vars map[string]string) ([]ProjectSecretStatus, error) {
	resolved, err := s.ProjectSecrets(projectPath, vars)
	if err != nil {
		return nil, err
	}
	out := make([]ProjectSecretStatus, len(resolved))
	if len(resolved) == 0 {
		return out, nil
	}
	if strings.TrimSpace(profile) == "" {
		for i, e := range resolved {
			out[i] = ProjectSecretStatus{
				Entry:  e,
				Status: "unresolved",
				Detail: "Bind a Databricks workspace profile to this stage to verify secret access.",
			}
		}
		return out, nil
	}
	w, err := s.pool.get(profile)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretTimeout)
	defer cancel()

	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for i, entry := range resolved {
		if strings.Contains(entry.ResolvedFullName, "${") || entry.ResolvedFullName == "" {
			out[i] = ProjectSecretStatus{
				Entry:  entry,
				Status: "unresolved",
				Detail: "Stage variable not set for this target (configure stage catalog/schema or variables).",
			}
			continue
		}
		wg.Add(1)
		go func(idx int, e secrets.ResolvedEntry) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			sec, err := w.secretsUC.GetSecret(ctx, catalog.GetSecretRequest{
				FullName:     e.ResolvedFullName,
				IncludeValue: false,
			})
			switch {
			case err == nil:
				sum := summarizeSecret(sec)
				out[idx] = ProjectSecretStatus{
					Entry:   e,
					Status:  "ready",
					Detail:  "Available in Unity Catalog",
					Summary: &sum,
				}
			case errors.Is(err, apierr.ErrNotFound):
				out[idx] = ProjectSecretStatus{
					Entry:  e,
					Status: "missing",
					Detail: "Secret does not exist in this workspace yet.",
				}
			case errors.Is(err, apierr.ErrPermissionDenied):
				out[idx] = ProjectSecretStatus{
					Entry:  e,
					Status: "denied",
					Detail: "You do not have Unity Catalog access to this secret. Request READ_SECRET from its owner.",
				}
			default:
				out[idx] = ProjectSecretStatus{
					Entry:  e,
					Status: "error",
					Detail: formatSecretErr(err).Error(),
				}
			}
		}(i, entry)
	}
	wg.Wait()
	return out, nil
}

// LocalCodeSnippets returns ready-to-copy Python and shell helpers that load
// the project's Unity Catalog secrets into memory at runtime (never writing a
// .env file to disk).
func (s *SecretService) LocalCodeSnippets(profile, projectPath string, vars map[string]string) (LocalSecretSnippets, error) {
	resolved, err := s.ProjectSecrets(projectPath, vars)
	if err != nil {
		return LocalSecretSnippets{}, err
	}
	return LocalSecretSnippets{
		Python:     secrets.LocalPythonLoaderSnippet(profile, resolved),
		Bash:       secrets.LocalShellSnippet("bash", profile, resolved),
		PowerShell: secrets.LocalShellSnippet("powershell", profile, resolved),
	}, nil
}

func toCatalogPrivileges(raw []string) []catalog.Privilege {
	seen := map[string]bool{}
	out := make([]catalog.Privilege, 0, len(raw))
	for _, r := range raw {
		p := strings.ToUpper(strings.TrimSpace(r))
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, catalog.Privilege(p))
	}
	return out
}

func formatSecretErr(err error) error {
	if err == nil {
		return nil
	}
	msg := cleanErr(err)
	low := strings.ToLower(msg)
	if strings.Contains(low, "404") && strings.Contains(low, "unity-catalog/secrets") {
		return errors.New("Unity Catalog secrets are not enabled on this workspace yet (requires UC secrets enabled in your Databricks account/metastore).")
	}
	return errors.New(msg)
}
