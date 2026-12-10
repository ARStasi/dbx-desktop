import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  SecretService,
  SQLService,
  type SecretPermissions,
  type SecretSummary,
  type Workspace,
} from "../../bindings/dbx-desktop";
import type { CatalogFavorite } from "../../bindings/dbx-desktop/internal/settings/models";
import { ConfirmDialog } from "../dialogs";
import { displayName, errorText, relativeTime } from "../lib";
import { effectiveSecurity, filterCatalogsByVisibility, requiresTypedConfirmation } from "../workspaces/model";
import {
  formatDateShort,
  groupGrantsByPrincipal,
  pythonDbutilsSnippet,
  pythonLocalSdkSnippet,
  secretExpiryState,
  sqlGrantSnippet,
} from "./model";
import { CreateSecretDialog, EditSecretDialog, ShareSecretDialog } from "./SecretDialogs";
import "./secrets.css";

type SnippetTab = "notebook" | "local" | "sql";

type DialogState =
  | { kind: "create" }
  | { kind: "edit"; secret: SecretSummary }
  | { kind: "share-secret"; secret: SecretSummary }
  | { kind: "share-schema" }
  | { kind: "delete"; secret: SecretSummary }
  | null;

export function SecretsView(props: {
  workspace: Workspace;
  visible: boolean;
  authEpoch?: number;
}) {
  const ws = props.workspace;
  const profile = ws.profile.name;
  const sec = effectiveSecurity(ws.meta);
  const visibility = ws.meta.visibility;

  const [catalogs, setCatalogs] = useState<string[]>([]);
  const [schemas, setSchemas] = useState<string[]>([]);
  const [catalog, setCatalog] = useState("");
  const [schema, setSchema] = useState("");
  const [schemaFilter, setSchemaFilter] = useState("");
  const [defaultLoc, setDefaultLoc] = useState<{ catalog: string; schema: string }>({ catalog: "", schema: "" });
  const [pinnedSchemas, setPinnedSchemas] = useState<CatalogFavorite[]>([]);

  const [secretsList, setSecretsList] = useState<SecretSummary[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState("");
  const [secretFilter, setSecretFilter] = useState("");

  const [selectedName, setSelectedName] = useState("");
  const [revealedValue, setRevealedValue] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState("");
  const revealTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [snippetTab, setSnippetTab] = useState<SnippetTab>("notebook");
  const [perms, setPerms] = useState<SecretPermissions | null>(null);
  const [loadingPerms, setLoadingPerms] = useState(false);

  const [dialog, setDialog] = useState<DialogState>(null);
  const [notice, setNotice] = useState("");
  const [copiedKey, setCopiedKey] = useState("");

  const selected = useMemo(
    () => secretsList.find((s) => s.fullName === selectedName) ?? null,
    [secretsList, selectedName],
  );

  const clearRevealed = useCallback(() => {
    if (revealTimer.current) {
      clearTimeout(revealTimer.current);
      revealTimer.current = null;
    }
    setRevealedValue(null);
    setRevealError("");
  }, []);

  useEffect(() => () => clearRevealed(), [clearRevealed]);

  // Bootstrap catalogs + saved secrets defaults.
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [st, cats] = await Promise.all([
          SecretService.State(profile).catch(() => null),
          SQLService.ListCatalogs(profile).catch(() => []),
        ]);
        if (!live) return;
        const filtered = filterCatalogsByVisibility(cats ?? [], st?.catalogPrefs?.visible, visibility);
        setCatalogs(filtered);
        const defCat = st?.defaultCatalog ?? "";
        const defSch = st?.defaultSchema ?? "";
        setDefaultLoc({ catalog: defCat, schema: defSch });
        setPinnedSchemas(st?.pinnedSchemas ?? []);

        const pickCat =
          (defCat && filtered.includes(defCat) ? defCat : "") ||
          (filtered.includes("main") ? "main" : "") ||
          filtered.find((c) => c !== "system" && !c.startsWith("__")) ||
          filtered[0] ||
          "";
        setCatalog(pickCat);
        if (pickCat && pickCat === defCat && defSch) {
          setSchema(defSch);
        }
      } catch (e) {
        if (live) setListError(errorText(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [profile, props.authEpoch, visibility]);

  // Load schemas when catalog changes.
  useEffect(() => {
    if (!catalog) {
      setSchemas([]);
      setSchema("");
      return;
    }
    let live = true;
    SQLService.ListSchemas(profile, catalog)
      .then((list) => {
        if (!live) return;
        const clean = (list ?? []).filter((s) => s !== "information_schema");
        setSchemas(clean);
        setSchema((cur) => {
          if (cur && clean.includes(cur)) return cur;
          if (defaultLoc.catalog === catalog && defaultLoc.schema && clean.includes(defaultLoc.schema)) {
            return defaultLoc.schema;
          }
          if (clean.includes("default")) return "default";
          return clean[0] ?? "";
        });
      })
      .catch((e) => {
        if (live) setListError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [profile, catalog, defaultLoc.catalog, defaultLoc.schema]);

  const loadSecrets = useCallback(async () => {
    if (!catalog || !schema) {
      setSecretsList([]);
      return;
    }
    setLoadingList(true);
    setListError("");
    try {
      const list = (await SecretService.ListSecrets(profile, catalog, schema)) ?? [];
      setSecretsList(list);
      setSelectedName((cur) => (list.some((x) => x.fullName === cur) ? cur : list[0]?.fullName ?? ""));
    } catch (e) {
      setSecretsList([]);
      setListError(errorText(e));
    } finally {
      setLoadingList(false);
    }
  }, [profile, catalog, schema]);

  useEffect(() => {
    clearRevealed();
    loadSecrets();
  }, [loadSecrets, clearRevealed]);

  // Load permissions whenever selected secret changes.
  const loadSelectedPerms = useCallback(async () => {
    if (!selected) {
      setPerms(null);
      return;
    }
    setLoadingPerms(true);
    try {
      const p = await SecretService.GetPermissions(profile, "secret", selected.fullName);
      setPerms(p);
    } catch {
      setPerms(null);
    } finally {
      setLoadingPerms(false);
    }
  }, [profile, selected]);

  useEffect(() => {
    clearRevealed();
    loadSelectedPerms();
  }, [selected?.fullName, loadSelectedPerms, clearRevealed]);

  const onReveal = async () => {
    if (!selected) return;
    if (revealedValue !== null) {
      clearRevealed();
      return;
    }
    setRevealing(true);
    setRevealError("");
    try {
      const val = await SecretService.RevealSecret(profile, selected.fullName);
      setRevealedValue(val);
      revealTimer.current = setTimeout(() => {
        setRevealedValue(null);
      }, 30_000);
    } catch (e) {
      setRevealError(errorText(e));
    } finally {
      setRevealing(false);
    }
  };

  const copyText = async (key: string, text: string, label?: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (label) setNotice(label);
      setTimeout(() => setCopiedKey((k) => (k === key ? "" : k)), 1800);
    } catch {
      // ignore
    }
  };

  const onSetDefault = async () => {
    if (!catalog || !schema) return;
    try {
      const prefs = await SecretService.SaveDefaultLocation(profile, catalog, schema);
      setDefaultLoc({ catalog: prefs.defaultCatalog ?? catalog, schema: prefs.defaultSchema ?? schema });
      setNotice(`Default secrets schema set to ${catalog}.${schema}. Quick-add in notebooks will default here.`);
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const onTogglePin = async (cat: string, sch: string) => {
    try {
      const prefs = await SecretService.TogglePinSchema(profile, cat, sch);
      setPinnedSchemas(prefs.pinnedSchemas ?? []);
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const onDeleteConfirm = async (s: SecretSummary) => {
    setDialog(null);
    try {
      await SecretService.DeleteSecret(profile, s.fullName);
      setNotice(`Deleted secret ${s.fullName}`);
      clearRevealed();
      await loadSecrets();
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const filteredSchemas = useMemo(() => {
    const q = schemaFilter.trim().toLowerCase();
    return q ? schemas.filter((s) => s.toLowerCase().includes(q)) : schemas;
  }, [schemas, schemaFilter]);

  const filteredSecrets = useMemo(() => {
    const q = secretFilter.trim().toLowerCase();
    if (!q) return secretsList;
    return secretsList.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.comment.toLowerCase().includes(q) ||
        s.owner.toLowerCase().includes(q),
    );
  }, [secretsList, secretFilter]);

  const grantGroups = useMemo(
    () => groupGrantsByPrincipal(perms?.direct ?? [], perms?.effective ?? []),
    [perms],
  );

  const isCurrentDefault = catalog !== "" && schema !== "" && defaultLoc.catalog === catalog && defaultLoc.schema === schema;
  const isPinned = (c: string, s: string) => pinnedSchemas.some((p) => p.catalog === c && p.schema === s);

  const snippetText = useMemo(() => {
    if (!selected) return "";
    if (snippetTab === "notebook") {
      return pythonDbutilsSnippet(selected.catalog, selected.schema, selected.name);
    }
    if (snippetTab === "local") {
      return pythonLocalSdkSnippet(selected.catalog, selected.schema, selected.name, profile);
    }
    return sqlGrantSnippet(selected.catalog, selected.schema, selected.name, "", ["READ_SECRET"], true);
  }, [selected, snippetTab, profile]);

  return (
    <div className="sec-view">
      <aside className="sec-side" aria-label="Unity Catalog secret schemas">
        <div className="sec-side-head">
          <div className="sec-side-title">
            <h3>Unity Catalog Secrets</h3>
          </div>
          <select
            className="input select"
            aria-label="Catalog"
            value={catalog}
            onChange={(e) => {
              setCatalog(e.target.value);
              setSchema("");
            }}
          >
            {catalogs.length === 0 && <option value="">No catalogs</option>}
            {catalogs.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <input
            className="input"
            value={schemaFilter}
            onChange={(e) => setSchemaFilter(e.target.value)}
            placeholder="Filter schemas…"
            aria-label="Filter schemas"
          />
        </div>

        <div className="sec-side-body">
          {pinnedSchemas.length > 0 && (
            <div>
              <div className="sec-side-group-label">Pinned schemas</div>
              <div className="sec-schema-list">
                {pinnedSchemas.map((p) => {
                  const active = p.catalog === catalog && p.schema === schema;
                  return (
                    <div key={`${p.catalog}.${p.schema}`} className={`sec-schema-row${active ? " active" : ""}`}>
                      <button
                        type="button"
                        className="sec-schema-btn"
                        onClick={() => {
                          setCatalog(p.catalog);
                          setSchema(p.schema ?? "");
                        }}
                      >
                        <span className="sec-schema-name mono">
                          {p.catalog}.{p.schema}
                        </span>
                        {defaultLoc.catalog === p.catalog && defaultLoc.schema === p.schema && (
                          <span className="sec-default-pill">Default</span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        title="Unpin schema"
                        aria-label={`Unpin ${p.catalog}.${p.schema}`}
                        onClick={() => onTogglePin(p.catalog, p.schema ?? "")}
                      >
                        ★
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <div className="sec-side-group-label">Schemas in {catalog || "—"}</div>
            <div className="sec-schema-list">
              {filteredSchemas.map((s) => {
                const active = s === schema;
                const pinned = isPinned(catalog, s);
                return (
                  <div key={s} className={`sec-schema-row${active ? " active" : ""}`}>
                    <button type="button" className="sec-schema-btn" onClick={() => setSchema(s)}>
                      <span className="sec-schema-name">{s}</span>
                      {defaultLoc.catalog === catalog && defaultLoc.schema === s && (
                        <span className="sec-default-pill">Default</span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={pinned ? "Unpin schema" : "Pin schema"}
                      aria-label={pinned ? `Unpin ${s}` : `Pin ${s}`}
                      onClick={() => onTogglePin(catalog, s)}
                    >
                      {pinned ? "★" : "☆"}
                    </button>
                  </div>
                );
              })}
              {filteredSchemas.length === 0 && (
                <p className="muted" style={{ padding: "4px 8px", margin: 0, fontSize: 12.5 }}>
                  No schemas found.
                </p>
              )}
            </div>
          </div>
        </div>
      </aside>

      <section className="sec-main">
        <div className="sec-toolbar">
          <div className="sec-loc">
            <span className="mono">{catalog && schema ? `${catalog}.${schema}` : "Choose a schema"}</span>
            {isCurrentDefault && <span className="sec-default-pill">Default for notebooks</span>}
          </div>
          <span className="toolbar-gap" />
          <input
            className="input"
            style={{ width: 200 }}
            value={secretFilter}
            onChange={(e) => setSecretFilter(e.target.value)}
            placeholder="Filter secrets…"
            aria-label="Filter secrets"
          />
          {catalog && schema && !isCurrentDefault && (
            <button
              type="button"
              className="btn small"
              onClick={onSetDefault}
              title="Use this schema by default when adding secrets from notebooks"
            >
              Set as default
            </button>
          )}
          {catalog && schema && (
            <button
              type="button"
              className="btn small"
              onClick={() => setDialog({ kind: "share-schema" })}
              title="Manage team permissions on all secrets in this schema"
            >
              Share schema…
            </button>
          )}
          <button type="button" className="btn small" onClick={loadSecrets} disabled={loadingList || !schema}>
            Refresh
          </button>
          {!sec.readOnly && (
            <button
              type="button"
              className="btn primary small"
              disabled={!catalog || !schema}
              onClick={() => setDialog({ kind: "create" })}
            >
              ＋ New secret
            </button>
          )}
        </div>

        {notice && (
          <div className="banner" style={{ margin: "8px 16px 0" }}>
            <span>{notice}</span>
            <button type="button" className="icon-btn" onClick={() => setNotice("")} aria-label="Dismiss notice">
              ×
            </button>
          </div>
        )}

        {sec.readOnly && (
          <div className="banner" style={{ margin: "8px 16px 0" }}>
            <span>
              <strong>{displayName(ws)}</strong> is in Read-only security mode. Creating, rotating, deleting, and
              sharing secrets are disabled.
            </span>
          </div>
        )}

        <div className="sec-body">
          <div className="sec-list-pane">
            {loadingList ? (
              <p className="muted">Loading Unity Catalog secrets…</p>
            ) : listError ? (
              <div className="sec-empty-card">
                <p className="err" style={{ margin: 0 }}>{listError}</p>
                <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
                  Make sure you have USE CATALOG and USE SCHEMA on <span className="mono">{catalog}.{schema}</span>,
                  and that Unity Catalog secrets are enabled for this metastore.
                </p>
              </div>
            ) : !catalog || !schema ? (
              <div className="sec-empty-card">
                <p className="muted" style={{ margin: 0 }}>Select a catalog and schema on the left to manage secrets.</p>
              </div>
            ) : filteredSecrets.length === 0 ? (
              <div className="sec-empty-card">
                <strong>No Unity Catalog secrets in {catalog}.{schema}</strong>
                <p className="muted" style={{ margin: 0, maxWidth: 420, fontSize: 13 }}>
                  Store API keys, passwords, and tokens here once—then call{" "}
                  <span className="mono">dbutils.secrets.get(catalog=..., schema=..., key=...)</span> in notebooks or
                  share them with teammates using Unity Catalog permissions.
                </p>
                {!sec.readOnly && (
                  <button type="button" className="btn primary" onClick={() => setDialog({ kind: "create" })}>
                    ＋ Add first secret
                  </button>
                )}
              </div>
            ) : (
              <table className="sec-table">
                <thead>
                  <tr>
                    <th>Secret</th>
                    <th>Owner</th>
                    <th>Updated</th>
                    <th>Expires</th>
                    <th style={{ textAlign: "right" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredSecrets.map((s) => {
                    const exp = secretExpiryState(s.expireTime);
                    const isSel = s.fullName === selectedName;
                    return (
                      <tr
                        key={s.fullName}
                        className={isSel ? "selected" : undefined}
                        onClick={() => setSelectedName(s.fullName)}
                      >
                        <td>
                          <div className="sec-name-cell">
                            <div className="sec-name-line">
                              <span className="mono">{s.name}</span>
                              {exp === "expired" && <span className="sec-badge-expired">Expired</span>}
                              {exp === "soon" && <span className="sec-badge-soon">Expiring soon</span>}
                            </div>
                            {s.comment && <div className="sec-comment" title={s.comment}>{s.comment}</div>}
                          </div>
                        </td>
                        <td className="muted">{s.effectiveOwner || s.owner || "—"}</td>
                        <td className="muted">{s.updateTime ? relativeTime(s.updateTime) : "—"}</td>
                        <td className="muted">{formatDateShort(s.expireTime)}</td>
                        <td onClick={(e) => e.stopPropagation()}>
                          <div className="sec-row-actions">
                            <button
                              type="button"
                              className="btn small"
                              onClick={() =>
                                copyText(
                                  `py:${s.fullName}`,
                                  pythonDbutilsSnippet(s.catalog, s.schema, s.name),
                                  `Copied dbutils.secrets.get snippet for ${s.name}`,
                                )
                              }
                            >
                              {copiedKey === `py:${s.fullName}` ? "Copied" : "Copy Python"}
                            </button>
                            <button
                              type="button"
                              className="btn small"
                              onClick={() => setDialog({ kind: "share-secret", secret: s })}
                            >
                              Share
                            </button>
                            {!sec.readOnly && (
                              <>
                                <button
                                  type="button"
                                  className="btn small"
                                  onClick={() => setDialog({ kind: "edit", secret: s })}
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  className="btn small"
                                  onClick={() => setDialog({ kind: "delete", secret: s })}
                                >
                                  Delete
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {selected && (
            <aside className="sec-inspector" aria-label="Secret details">
              <div className="sec-insp-head">
                <div>
                  <h3 className="mono">{selected.name}</h3>
                  <div className="muted mono" style={{ fontSize: 12 }}>
                    {selected.fullName}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => copyText("full", selected.fullName, "Copied three-level secret name")}
                >
                  {copiedKey === "full" ? "Copied" : "Copy name"}
                </button>
              </div>

              {selected.comment && <p style={{ margin: 0, fontSize: 13 }}>{selected.comment}</p>}

              <div className="sec-section">
                <div className="sec-section-head">
                  <h4>Value (masked)</h4>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button type="button" className="btn small" onClick={onReveal} disabled={revealing}>
                      {revealing ? "Fetching…" : revealedValue !== null ? "Hide" : "Reveal"}
                    </button>
                    {revealedValue !== null && (
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => copyText("val", revealedValue, "Copied secret value to clipboard")}
                      >
                        {copiedKey === "val" ? "Copied" : "Copy"}
                      </button>
                    )}
                  </div>
                </div>
                <div className="sec-value-box">
                  <span className="sec-value-text">
                    {revealedValue !== null ? revealedValue : "••••••••••••••••••••"}
                  </span>
                </div>
                {revealedValue !== null && (
                  <p className="muted" style={{ margin: 0, fontSize: 11.5 }}>
                    Auto-hides after 30 seconds. Never stored locally by dbx-desktop.
                  </p>
                )}
                {revealError && <p className="err" style={{ margin: 0 }}>{revealError}</p>}
              </div>

              <div className="sec-section">
                <div className="sec-section-head">
                  <h4>Use in code</h4>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => copyText("snippet", snippetText, "Copied code snippet")}
                  >
                    {copiedKey === "snippet" ? "Copied" : "Copy"}
                  </button>
                </div>
                <div className="sec-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    className="sec-tab"
                    aria-selected={snippetTab === "notebook"}
                    onClick={() => setSnippetTab("notebook")}
                  >
                    Notebook (dbutils)
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="sec-tab"
                    aria-selected={snippetTab === "local"}
                    onClick={() => setSnippetTab("local")}
                  >
                    Local Python
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="sec-tab"
                    aria-selected={snippetTab === "sql"}
                    onClick={() => setSnippetTab("sql")}
                  >
                    GRANT SQL
                  </button>
                </div>
                <pre className="sec-code">{snippetText}</pre>
                {snippetTab === "notebook" && (
                  <p className="muted" style={{ margin: 0, fontSize: 11.5 }}>
                    Works natively on Databricks (DBR 17.3+ / Serverless v4+) and locally in dbx-desktop Serverless
                    notebooks with automatic [REDACTED] output scrubbing.
                  </p>
                )}
              </div>

              <div className="sec-section">
                <div className="sec-section-head">
                  <h4>Shared with (Unity Catalog)</h4>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => setDialog({ kind: "share-secret", secret: selected })}
                  >
                    {sec.readOnly ? "View access…" : "Share…"}
                  </button>
                </div>
                {loadingPerms ? (
                  <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>Loading grants…</p>
                ) : grantGroups.length === 0 ? (
                  <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
                    Only the owner ({selected.effectiveOwner || selected.owner || "creator"}) and admins currently have
                    access.
                  </p>
                ) : (
                  <div className="sec-grant-list">
                    {grantGroups.map((g) => (
                      <div key={g.principal} className="sec-grant-row">
                        <div>
                          <div className="sec-grant-principal">{g.principal}</div>
                          <div className="sec-grant-pills">
                            {g.direct.map((priv) => (
                              <span key={`d:${priv}`} className="sec-priv-pill">
                                {priv}
                              </span>
                            ))}
                            {g.inherited.map((inh) => (
                              <span key={`i:${inh.privilege}:${inh.fromName}`} className="sec-priv-pill inherited">
                                {inh.privilege} ({inh.fromType.toLowerCase()})
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="sec-section">
                <h4>Details</h4>
                <dl className="sec-meta-grid">
                  <dt>Owner</dt>
                  <dd>{selected.effectiveOwner || selected.owner || "—"}</dd>
                  <dt>Created</dt>
                  <dd>
                    {formatDateShort(selected.createTime)}
                    {selected.createdBy ? ` by ${selected.createdBy}` : ""}
                  </dd>
                  <dt>Updated</dt>
                  <dd>
                    {formatDateShort(selected.updateTime)}
                    {selected.updatedBy ? ` by ${selected.updatedBy}` : ""}
                  </dd>
                  <dt>Expires</dt>
                  <dd>{formatDateShort(selected.expireTime)}</dd>
                </dl>
              </div>
            </aside>
          )}
        </div>
      </section>

      {dialog?.kind === "create" && (
        <CreateSecretDialog
          profile={profile}
          initialCatalog={catalog}
          initialSchema={schema}
          visibility={visibility}
          onClose={() => setDialog(null)}
          onCreated={(res) => {
            setDialog(null);
            if (res.secret.catalog !== catalog) setCatalog(res.secret.catalog);
            if (res.secret.schema !== schema) setSchema(res.secret.schema);
            setSelectedName(res.secret.fullName);
            const warn = res.shareWarnings?.length ? ` (${res.shareWarnings[0]})` : "";
            setNotice(`Created secret ${res.secret.fullName}${res.shareApplied ? " and shared access" : ""}${warn}`);
            loadSecrets();
          }}
        />
      )}

      {dialog?.kind === "edit" && (
        <EditSecretDialog
          profile={profile}
          secret={dialog.secret}
          onClose={() => setDialog(null)}
          onUpdated={(upd) => {
            setDialog(null);
            setNotice(`Updated secret ${upd.fullName}`);
            clearRevealed();
            loadSecrets();
          }}
        />
      )}

      {dialog?.kind === "share-secret" && (
        <ShareSecretDialog
          profile={profile}
          catalog={dialog.secret.catalog}
          schema={dialog.secret.schema}
          secretName={dialog.secret.name}
          readOnly={sec.readOnly}
          onClose={() => setDialog(null)}
          onChanged={loadSelectedPerms}
        />
      )}

      {dialog?.kind === "share-schema" && (
        <ShareSecretDialog
          profile={profile}
          catalog={catalog}
          schema={schema}
          readOnly={sec.readOnly}
          onClose={() => setDialog(null)}
          onChanged={loadSelectedPerms}
        />
      )}

      {dialog?.kind === "delete" && (
        <ConfirmDialog
          title={`Delete secret ${dialog.secret.name}?`}
          confirmLabel="Delete secret"
          danger
          requireText={requiresTypedConfirmation("destructive", sec) ? dialog.secret.name : undefined}
          onClose={() => setDialog(null)}
          onConfirm={() => onDeleteConfirm(dialog.secret)}
        >
          <p>
            This permanently removes <strong className="mono">{dialog.secret.fullName}</strong> from{" "}
            <strong>{displayName(ws)}</strong>. Any notebooks, jobs, or teammates reading this secret will fail until
            it is recreated.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
