import { useEffect, useState, type FormEvent } from "react";
import {
  NotebookService,
  SQLService,
  WorkspaceService,
  type Cluster,
  type Warehouse,
  type Workspace,
} from "../../bindings/dbx-desktop";
import type {
  ExecutionDefaults,
  SecurityPrefs,
  VisibilityPrefs,
  WorkspaceMeta,
} from "../../bindings/dbx-desktop/internal/settings/models";
import { capabilityHas, useAllCapabilities } from "../access/useCapabilities";
import { Modal } from "../dialogs";
import { authLabel, displayName, errorText, shortHost } from "../lib";
import { connectWorkspace, disconnectWorkspace, useWorkspaceConnection } from "./connectionStore";
import {
  ATTRIBUTE_SUGGESTIONS,
  effectiveSecurity,
  formatAttributeLabel,
  inferCloudProvider,
  securityPreset,
  type SecurityLevel,
  type WorkspaceView,
} from "./model";

type ConfigTab = "identity" | "auth" | "execution" | "security" | "visibility";

interface AttrRow {
  id: string;
  key: string;
  value: string;
}

const ALL_CONFIGURABLE_VIEWS: { id: Exclude<WorkspaceView, "overview">; label: string; desc: string }[] = [
  { id: "sql", label: "SQL", desc: "SQL scratchpad, catalog browser, and query history" },
  { id: "notebooks", label: "Notebooks", desc: "Python & SQL notebooks on clusters or serverless" },
  { id: "volumes", label: "Volumes", desc: "Unity Catalog volumes file manager" },
  { id: "secrets", label: "Secrets", desc: "Unity Catalog secrets, team sharing, and notebook/local snippets" },
  { id: "jobs", label: "Jobs & Pipelines", desc: "Inspect job runs and pipeline updates" },
  { id: "data", label: "Data Explorer", desc: "Search and inspect visible metadata" },
  { id: "insights", label: "Insights", desc: "Cost, query performance, job reliability, and audit reports" },
];

export function WorkspaceConfigDialog(props: {
  workspace: Workspace;
  palette: string[];
  existingGroups: string[];
  cliReady: boolean;
  initialTab?: ConfigTab;
  onSignIn: (ws: Workspace) => void;
  onSwitchToOAuth: (ws: Workspace) => void;
  onSetDefault: (ws: Workspace) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const ws = props.workspace;
  const profile = ws.profile.name;
  const conn = useWorkspaceConnection(profile);
  const allCaps = useAllCapabilities();
  const caps = allCaps[profile]?.caps;

  const [tab, setTab] = useState<ConfigTab>(props.initialTab ?? "identity");
  const [nickname, setNickname] = useState(ws.meta.nickname || "");
  const [description, setDescription] = useState(ws.meta.description || "");
  const [color, setColor] = useState(ws.meta.color || props.palette[0] || "#2272B4");
  const [group, setGroup] = useState(ws.meta.group || "");
  const [pinned, setPinned] = useState(!!ws.meta.pinned);
  const [hidden, setHidden] = useState(!!ws.meta.hidden);
  const [manualConnect, setManualConnect] = useState(!!ws.meta.manualConnect);
  const [tags, setTags] = useState<string[]>(ws.meta.tags ?? []);
  const [tagDraft, setTagDraft] = useState("");
  const [attrs, setAttrs] = useState<AttrRow[]>(() =>
    Object.entries(ws.meta.attributes ?? {})
      .filter(([, v]) => !!v)
      .map(([k, v], i) => ({ id: `${i}-${k}`, key: k, value: v ?? "" })),
  );

  // Execution defaults
  const [defaultVolume, setDefaultVolume] = useState(ws.meta.defaultVolume || "");
  const [execution, setExecution] = useState<ExecutionDefaults>({
    defaultWarehouseId: ws.meta.execution?.defaultWarehouseId || "",
    defaultClusterId: ws.meta.execution?.defaultClusterId || "",
    defaultCatalog: ws.meta.execution?.defaultCatalog || "",
    defaultSchema: ws.meta.execution?.defaultSchema || "",
    rowLimit: ws.meta.execution?.rowLimit || 0,
    workspaceRootPath: ws.meta.execution?.workspaceRootPath || "",
  });

  // Security preferences
  const initialSec = effectiveSecurity(ws.meta);
  const [prod, setProd] = useState(ws.meta.prod);
  const [security, setSecurity] = useState<SecurityPrefs>({
    level: initialSec.level,
    readOnly: initialSec.readOnly,
    confirmWrites: initialSec.confirmWrites,
    confirmDestructive: initialSec.confirmDestructive,
    confirmComputeStart: initialSec.confirmComputeStart,
    genieMode: initialSec.genieMode,
    highlightBanner: initialSec.highlightBanner,
    customized: ws.meta.security?.customized ?? false,
  });

  // Resource visibility
  const [visibility, setVisibility] = useState<VisibilityPrefs>({
    hiddenViews: [...(ws.meta.visibility?.hiddenViews ?? [])],
    hideSystemCatalogs: !!ws.meta.visibility?.hideSystemCatalogs,
    hiddenCatalogs: [...(ws.meta.visibility?.hiddenCatalogs ?? [])],
  });
  const [hiddenCatDraft, setHiddenCatDraft] = useState("");

  // Live resource lists for dropdown helpers
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [catalogs, setCatalogs] = useState<string[]>([]);
  const [schemas, setSchemas] = useState<string[]>([]);
  const [loadingResources, setLoadingResources] = useState(false);

  // PAT update inline form
  const [showPatEdit, setShowPatEdit] = useState(false);
  const [newToken, setNewToken] = useState("");
  const [tokenMsg, setTokenMsg] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Load workspace compute & catalogs lazily when Execution or Visibility tabs are opened.
  useEffect(() => {
    if (tab !== "execution" && tab !== "visibility") return;
    if (conn.status !== "connected") return;
    let live = true;
    setLoadingResources(true);
    Promise.all([
      SQLService.ListWarehouses(profile).catch(() => []),
      NotebookService.ListClusters(profile).catch(() => []),
      SQLService.ListCatalogs(profile).catch(() => []),
    ]).then(([whs, cls, cats]) => {
      if (!live) return;
      setWarehouses(whs ?? []);
      setClusters(cls ?? []);
      setCatalogs(cats ?? []);
      setLoadingResources(false);
    });
    return () => {
      live = false;
    };
  }, [tab, conn.status, profile]);

  useEffect(() => {
    const cat = execution.defaultCatalog?.trim();
    if (!cat || conn.status !== "connected") {
      setSchemas([]);
      return;
    }
    let live = true;
    SQLService.ListSchemas(profile, cat)
      .then((s) => live && setSchemas(s ?? []))
      .catch(() => live && setSchemas([]));
    return () => {
      live = false;
    };
  }, [execution.defaultCatalog, conn.status, profile]);

  const addTag = (raw: string) => {
    const clean = raw.trim().replace(/^#/, "");
    if (!clean) return;
    if (tags.some((t) => t.toLowerCase() === clean.toLowerCase())) {
      setTagDraft("");
      return;
    }
    setTags([...tags, clean]);
    setTagDraft("");
  };

  const addAttr = (key = "", value = "") => {
    setAttrs((prev) => {
      if (key && prev.some((r) => r.key.toLowerCase() === key.toLowerCase())) {
        return prev;
      }
      return [...prev, { id: `${Date.now()}-${Math.random()}`, key, value }];
    });
  };

  const applyPreset = (level: SecurityLevel) => {
    const p = securityPreset(level);
    setSecurity(p);
    setProd(level === "strict");
  };

  const patchSecurity = (patch: Partial<SecurityPrefs>) => {
    setSecurity((cur) => {
      const next: SecurityPrefs = { ...cur, ...patch, customized: true };
      if (next.readOnly) {
        next.level = "read-only";
        if (next.genieMode === "edit") next.genieMode = "ask";
      } else if (next.level === "read-only") {
        next.level = prod ? "strict" : next.confirmWrites ? "elevated" : "standard";
      }
      return next;
    });
  };

  const toggleHiddenView = (id: string) => {
    setVisibility((v) => {
      const cur = v.hiddenViews ?? [];
      const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
      return { ...v, hiddenViews: next };
    });
  };

  const toggleHiddenCatalog = (cat: string) => {
    setVisibility((v) => {
      const cur = v.hiddenCatalogs ?? [];
      const next = cur.includes(cat) ? cur.filter((x) => x !== cat) : [...cur, cat];
      return { ...v, hiddenCatalogs: next };
    });
  };

  const handleUpdateToken = async () => {
    if (!newToken.trim()) return;
    setBusy(true);
    setError("");
    setTokenMsg("");
    try {
      await WorkspaceService.UpdateWorkspaceToken(profile, newToken.trim());
      setNewToken("");
      setShowPatEdit(false);
      setTokenMsg("Personal access token updated.");
      await connectWorkspace(profile, true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const attrMap: Record<string, string> = {};
      for (const row of attrs) {
        const k = row.key.trim();
        const v = row.value.trim();
        if (k && v) attrMap[k] = v;
      }
      const nextMeta: WorkspaceMeta = {
        ...ws.meta,
        nickname: nickname.trim(),
        description: description.trim(),
        color,
        prod,
        defaultVolume: defaultVolume.trim(),
        group: group.trim(),
        pinned,
        hidden,
        manualConnect,
        tags,
        attributes: Object.keys(attrMap).length > 0 ? attrMap : null,
        execution: {
          defaultWarehouseId: execution.defaultWarehouseId?.trim() || "",
          defaultClusterId: execution.defaultClusterId?.trim() || "",
          defaultCatalog: execution.defaultCatalog?.trim() || "",
          defaultSchema: execution.defaultSchema?.trim() || "",
          rowLimit: execution.rowLimit ? Math.max(0, Math.round(execution.rowLimit)) : 0,
          workspaceRootPath: execution.workspaceRootPath?.trim() || "",
        },
        security,
        visibility,
      };
      await WorkspaceService.UpdateMeta(profile, nextMeta);
      if (group.trim()) {
        await WorkspaceService.CreateGroup(group.trim(), "").catch(() => {});
      }
      props.onSaved();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  const inferredCloud = inferCloudProvider(ws.profile.host);
  const oauth = ws.profile.authType === "databricks-cli";

  return (
    <Modal title={`Configure ${displayName(ws)}`} onClose={props.onClose} locked={busy}>
      <form className="ws-config-form" onSubmit={submit}>
        <div className="ws-config-tabs" role="tablist" aria-label="Workspace configuration sections">
          {(
            [
              ["identity", "Identity & Grouping"],
              ["auth", "Auth & Connection"],
              ["execution", "Execution Defaults"],
              ["security", "Security"],
              ["visibility", "Visibility"],
            ] as [ConfigTab, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`ws-config-tab${tab === id ? " active" : ""}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="dialog-body ws-config-body">
          {tab === "identity" && (
            <>
              <div className="ws-config-grid-2">
                <div className="field">
                  <label htmlFor="cfg-nick">Display name (nickname)</label>
                  <input
                    id="cfg-nick"
                    className="input"
                    autoFocus
                    placeholder={profile}
                    value={nickname}
                    onChange={(e) => setNickname(e.target.value)}
                  />
                  <span className="hint">Profile name: <span className="mono">{profile}</span></span>
                </div>
                <div className="field">
                  <label htmlFor="cfg-group">Group / Folder</label>
                  <input
                    id="cfg-group"
                    className="input"
                    list="cfg-group-suggestions"
                    placeholder="e.g. Core Datalake or Core Datalake/Prod"
                    value={group}
                    onChange={(e) => setGroup(e.target.value)}
                  />
                  <datalist id="cfg-group-suggestions">
                    {props.existingGroups.map((g) => (
                      <option key={g} value={g} />
                    ))}
                  </datalist>
                  <span className="hint">Use <span className="mono">/</span> to nest subgroups (e.g. <span className="mono">Core Datalake/Prod</span>).</span>
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfg-desc">Description</label>
                <input
                  id="cfg-desc"
                  className="input"
                  placeholder="Optional purpose, team, or notes for this workspace"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>

              <div className="field">
                <span className="label">Accent color</span>
                <div className="ws-color-row">
                  <div className="swatches" role="radiogroup" aria-label="Color">
                    {props.palette.map((c) => (
                      <button
                        key={c}
                        type="button"
                        role="radio"
                        aria-checked={color.toLowerCase() === c.toLowerCase()}
                        aria-label={c}
                        className="swatch"
                        style={{ ["--dot" as string]: c }}
                        onClick={() => setColor(c)}
                      />
                    ))}
                  </div>
                  <label className="ws-custom-color" title="Pick any custom hex color">
                    <input
                      type="color"
                      value={/^#[0-9a-fA-F]{6}$/.test(color) ? color : "#2272B4"}
                      onChange={(e) => setColor(e.target.value)}
                    />
                    <span className="mono">{color}</span>
                  </label>
                </div>
              </div>

              <div className="field">
                <div className="ws-section-head">
                  <span className="label">Classification attributes</span>
                  <span className="hint">Group or filter by any dimension (environment, domain, region, customer, cloud, security…)</span>
                </div>
                <div className="ws-attr-suggestions">
                  {ATTRIBUTE_SUGGESTIONS.map((s) => (
                    <button
                      key={s.key}
                      type="button"
                      className="tag-pill"
                      onClick={() => addAttr(s.key, s.key === "cloud" ? inferredCloud : "")}
                    >
                      + {s.label}
                    </button>
                  ))}
                </div>
                <div className="ws-attr-list">
                  {attrs.map((row) => (
                    <div key={row.id} className="ws-attr-row">
                      <input
                        className="input"
                        placeholder="Dimension (e.g. region)"
                        value={row.key}
                        onChange={(e) =>
                          setAttrs((prev) => prev.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)))
                        }
                      />
                      <input
                        className="input"
                        placeholder={
                          ATTRIBUTE_SUGGESTIONS.find((s) => s.key === row.key.toLowerCase())?.placeholder ||
                          "Value (e.g. eu-west)"
                        }
                        value={row.value}
                        onChange={(e) =>
                          setAttrs((prev) => prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)))
                        }
                      />
                      <button
                        type="button"
                        className="btn small"
                        aria-label={`Remove ${row.key || "attribute"}`}
                        onClick={() => setAttrs((prev) => prev.filter((r) => r.id !== row.id))}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <button type="button" className="btn small" onClick={() => addAttr()}>
                    + Custom attribute
                  </button>
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfg-tags">Tags</label>
                <div className="ws-tag-editor">
                  {tags.map((t) => (
                    <span key={t} className="ws-tag-chip">
                      #{t}
                      <button
                        type="button"
                        aria-label={`Remove tag ${t}`}
                        onClick={() => setTags(tags.filter((x) => x !== t))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <input
                    id="cfg-tags"
                    className="ws-tag-input"
                    placeholder="Add tag and press Enter…"
                    value={tagDraft}
                    onChange={(e) => setTagDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === ",") {
                        e.preventDefault();
                        addTag(tagDraft);
                      }
                    }}
                    onBlur={() => tagDraft.trim() && addTag(tagDraft)}
                  />
                </div>
              </div>

              <div className="ws-config-checks">
                <label className="check">
                  <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
                  <span>
                    <strong>Pin workspace</strong>
                    <br />
                    <span className="muted">Keep at the top of its group in the explorer.</span>
                  </span>
                </label>
                <label className="check">
                  <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
                  <span>
                    <strong>Hide from explorer</strong>
                    <br />
                    <span className="muted">Keep the profile in ~/.databrickscfg without showing it by default.</span>
                  </span>
                </label>
              </div>
            </>
          )}

          {tab === "auth" && (
            <>
              <div className="ws-auth-summary">
                <div className="row">
                  <span className={`ws-status-dot ${conn.status}`} aria-hidden="true" />
                  <strong>
                    {conn.status === "connected"
                      ? `Connected${conn.user ? ` as ${conn.user}` : ""}`
                      : conn.status === "connecting"
                        ? "Connecting…"
                        : conn.status === "expired"
                          ? "Sign-in expired"
                          : conn.status === "error"
                            ? "Connection error"
                            : "Disconnected"}
                  </strong>
                  <span className="badge">{ws.profile.hasToken ? "Plain-text token" : authLabel(ws.profile.authType)}</span>
                  {ws.profile.isDefault && <span className="badge">CLI default</span>}
                </div>
                <div className="sub mono">{shortHost(ws.profile.host) || "No host configured"}</div>
                {conn.error && <div className="inline-error">{conn.error}</div>}
                {tokenMsg && <div className="hint" style={{ color: "var(--ok)" }}>{tokenMsg}</div>}
              </div>

              <div className="row">
                {conn.status === "connected" ? (
                  <>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => connectWorkspace(profile, true)}
                    >
                      Reconnect
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => disconnectWorkspace(profile)}
                    >
                      Disconnect
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={conn.status === "connecting"}
                    onClick={() => connectWorkspace(profile, true)}
                  >
                    {conn.status === "connecting" ? "Connecting…" : "Connect now"}
                  </button>
                )}
                {oauth && (
                  <button
                    type="button"
                    className="btn small"
                    disabled={!props.cliReady}
                    onClick={() => props.onSignIn(ws)}
                  >
                    Sign in again (OAuth)
                  </button>
                )}
                {ws.profile.hasToken && (
                  <button
                    type="button"
                    className="btn small"
                    disabled={!props.cliReady}
                    onClick={() => props.onSwitchToOAuth(ws)}
                  >
                    Switch to OAuth
                  </button>
                )}
                <button
                  type="button"
                  className="btn small"
                  onClick={() => setShowPatEdit((v) => !v)}
                >
                  {ws.profile.hasToken ? "Update token" : "Set access token"}
                </button>
                {!ws.profile.isDefault && (
                  <button type="button" className="btn small" onClick={() => props.onSetDefault(ws)}>
                    Make CLI default
                  </button>
                )}
              </div>

              {showPatEdit && (
                <div className="ws-pat-box">
                  <div className="field">
                    <label htmlFor="cfg-pat">New personal access token</label>
                    <input
                      id="cfg-pat"
                      type="password"
                      className="input mono"
                      autoComplete="off"
                      placeholder="dapi…"
                      value={newToken}
                      onChange={(e) => setNewToken(e.target.value)}
                    />
                    <span className="hint">Stored in ~/.databrickscfg for profile [{profile}].</span>
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      className="btn small primary"
                      disabled={busy || !newToken.trim()}
                      onClick={handleUpdateToken}
                    >
                      Save token
                    </button>
                    <button type="button" className="btn small" onClick={() => setShowPatEdit(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <label className="check">
                <input
                  type="checkbox"
                  checked={manualConnect}
                  onChange={(e) => setManualConnect(e.target.checked)}
                />
                <span>
                  <strong>Connect manually only</strong>
                  <br />
                  <span className="muted">
                    Do not connect to this workspace automatically on startup or "Connect all". Useful for high-security
                    or production boundaries.
                  </span>
                </span>
              </label>
            </>
          )}

          {tab === "execution" && (
            <>
              {conn.status !== "connected" && (
                <div className="notice">
                  <span>Connect to this workspace to choose from live warehouses, clusters, and catalogs, or enter values manually below.</span>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => connectWorkspace(profile, true)}
                  >
                    Connect
                  </button>
                </div>
              )}

              <div className="ws-config-grid-2">
                <div className="field">
                  <label htmlFor="cfg-wh">Default SQL warehouse</label>
                  {warehouses.length > 0 ? (
                    <select
                      id="cfg-wh"
                      className="input"
                      value={execution.defaultWarehouseId || ""}
                      onChange={(e) => setExecution({ ...execution, defaultWarehouseId: e.target.value })}
                    >
                      <option value="">None (remember last used)</option>
                      {warehouses.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name} ({w.size || w.state})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="cfg-wh"
                      className="input mono"
                      placeholder="Warehouse ID (optional)"
                      value={execution.defaultWarehouseId || ""}
                      onChange={(e) => setExecution({ ...execution, defaultWarehouseId: e.target.value })}
                    />
                  )}
                </div>

                <div className="field">
                  <label htmlFor="cfg-cluster">Default notebook compute</label>
                  <select
                    id="cfg-cluster"
                    className="input"
                    value={execution.defaultClusterId || ""}
                    onChange={(e) => setExecution({ ...execution, defaultClusterId: e.target.value })}
                  >
                    <option value="">None (remember last used)</option>
                    <option value="serverless">Serverless</option>
                    {clusters.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.state})
                      </option>
                    ))}
                    {execution.defaultClusterId &&
                      execution.defaultClusterId !== "serverless" &&
                      !clusters.some((c) => c.id === execution.defaultClusterId) && (
                        <option value={execution.defaultClusterId}>{execution.defaultClusterId}</option>
                      )}
                  </select>
                </div>
              </div>

              <div className="ws-config-grid-2">
                <div className="field">
                  <label htmlFor="cfg-cat">Default catalog (SQL context)</label>
                  <input
                    id="cfg-cat"
                    className="input mono"
                    list="cfg-cat-list"
                    placeholder="e.g. main"
                    value={execution.defaultCatalog || ""}
                    onChange={(e) => setExecution({ ...execution, defaultCatalog: e.target.value })}
                  />
                  <datalist id="cfg-cat-list">
                    {catalogs.map((c) => (
                      <option key={c} value={c} />
                    ))}
                  </datalist>
                </div>
                <div className="field">
                  <label htmlFor="cfg-schema">Default schema (SQL context)</label>
                  <input
                    id="cfg-schema"
                    className="input mono"
                    list="cfg-schema-list"
                    placeholder="e.g. default"
                    value={execution.defaultSchema || ""}
                    onChange={(e) => setExecution({ ...execution, defaultSchema: e.target.value })}
                  />
                  <datalist id="cfg-schema-list">
                    {schemas.map((s) => (
                      <option key={s} value={s} />
                    ))}
                  </datalist>
                </div>
              </div>

              <div className="ws-config-grid-2">
                <div className="field">
                  <label htmlFor="cfg-vol">Default volume for uploads</label>
                  <input
                    id="cfg-vol"
                    className="input mono"
                    placeholder="catalog.schema.volume"
                    value={defaultVolume}
                    onChange={(e) => setDefaultVolume(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="cfg-rowlimit">SQL row limit</label>
                  <input
                    id="cfg-rowlimit"
                    type="number"
                    min={0}
                    max={10000}
                    step={100}
                    className="input mono"
                    placeholder="10000 (default)"
                    value={execution.rowLimit || ""}
                    onChange={(e) =>
                      setExecution({ ...execution, rowLimit: e.target.value ? Number(e.target.value) : 0 })
                    }
                  />
                  <span className="hint">Leave blank or 0 for default (10,000 rows).</span>
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfg-wsroot">Default workspace folder</label>
                <input
                  id="cfg-wsroot"
                  className="input mono"
                  placeholder="/Workspace/Shared/team"
                  value={execution.workspaceRootPath || ""}
                  onChange={(e) => setExecution({ ...execution, workspaceRootPath: e.target.value })}
                />
                <span className="hint">Optional starting path in the Databricks workspace files browser.</span>
              </div>
              {loadingResources && <div className="muted">Loading live resources from {displayName(ws)}…</div>}
            </>
          )}

          {tab === "security" && (
            <>
              <div className="field">
                <span className="label">Security preset</span>
                <div className="ws-preset-grid" role="radiogroup" aria-label="Security preset">
                  {(
                    [
                      ["standard", "Standard", "Confirm destructive actions only"],
                      ["elevated", "Elevated", "Confirm writes & Ask-only Genie"],
                      ["strict", "Strict / Prod", "Type profile name, confirm compute & banner"],
                      ["read-only", "Read-only", "Block all SQL & Volume mutations"],
                    ] as [SecurityLevel, string, string][]
                  ).map(([lvl, title, desc]) => (
                    <button
                      key={lvl}
                      type="button"
                      role="radio"
                      aria-checked={security.level === lvl}
                      className={`ws-preset-card${security.level === lvl ? " active" : ""}`}
                      onClick={() => applyPreset(lvl)}
                    >
                      <strong>{title}</strong>
                      <span className="muted">{desc}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="ws-config-checks">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={prod}
                    onChange={(e) => {
                      const nextProd = e.target.checked;
                      setProd(nextProd);
                      if (nextProd && !security.customized) {
                        applyPreset("strict");
                      } else if (!nextProd && security.level === "strict") {
                        patchSecurity({ level: "elevated" });
                      }
                    }}
                  />
                  <span>
                    <strong>Mark as production workspace</strong>
                    <br />
                    <span className="muted">Displays a Production badge and enforces stricter confirmations.</span>
                  </span>
                </label>

                <label className="check">
                  <input
                    type="checkbox"
                    checked={!!security.readOnly}
                    onChange={(e) => patchSecurity({ readOnly: e.target.checked })}
                  />
                  <span>
                    <strong>Read-only mode</strong>
                    <br />
                    <span className="muted">
                      Blocks write and destructive SQL statements, disables volume uploads/deletes/renames, and prevents
                      Genie file edits.
                    </span>
                  </span>
                </label>

                <label className="check">
                  <input
                    type="checkbox"
                    disabled={!!security.readOnly}
                    checked={!!security.readOnly || !!security.confirmWrites}
                    onChange={(e) => patchSecurity({ confirmWrites: e.target.checked })}
                  />
                  <span>
                    <strong>Confirm data-changing SQL statements</strong>
                    <br />
                    <span className="muted">Ask before INSERT, UPDATE, MERGE, CREATE, or ALTER.</span>
                  </span>
                </label>

                <label className="check">
                  <input
                    type="checkbox"
                    checked={!!security.confirmComputeStart}
                    onChange={(e) => patchSecurity({ confirmComputeStart: e.target.checked })}
                  />
                  <span>
                    <strong>Confirm starting stopped warehouses and clusters</strong>
                    <br />
                    <span className="muted">Prevents accidental compute spend on idle resources.</span>
                  </span>
                </label>

                <label className="check">
                  <input
                    type="checkbox"
                    checked={!!security.highlightBanner}
                    onChange={(e) => patchSecurity({ highlightBanner: e.target.checked })}
                  />
                  <span>
                    <strong>Prominent identity accent bar</strong>
                    <br />
                    <span className="muted">Highlight the workspace header so this boundary is unmistakable.</span>
                  </span>
                </label>
              </div>

              <div className="ws-config-grid-2">
                <div className="field">
                  <label htmlFor="cfg-destructive">Destructive action confirmation</label>
                  <select
                    id="cfg-destructive"
                    className="input"
                    value={security.confirmDestructive || "confirm"}
                    onChange={(e) => patchSecurity({ confirmDestructive: e.target.value })}
                  >
                    <option value="confirm">Standard confirmation dialog</option>
                    <option value="type-name">Require typing profile name ({profile})</option>
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="cfg-genie">Genie Code assistant policy</label>
                  <select
                    id="cfg-genie"
                    className="input"
                    value={security.genieMode || (prod ? "ask" : "edit")}
                    onChange={(e) => patchSecurity({ genieMode: e.target.value })}
                  >
                    <option value="edit" disabled={!!security.readOnly}>
                      Edit allowed by default
                    </option>
                    <option value="ask">Ask only (read-only suggestions)</option>
                    <option value="disabled">Disabled for this workspace</option>
                  </select>
                </div>
              </div>
            </>
          )}

          {tab === "visibility" && (
            <>
              <div className="field">
                <span className="label">Visible workspace sections</span>
                <span className="hint">
                  Hide views you do not use in this workspace. Sections restricted by Databricks permissions remain
                  hidden automatically.
                </span>
                <div className="ws-vis-list">
                  {ALL_CONFIGURABLE_VIEWS.map((v) => {
                    const userHidden = (visibility.hiddenViews ?? []).includes(v.id);
                    const hasCap =
                      v.id === "notebooks"
                        ? true
                        : capabilityHas(caps, v.id, v.id === "insights");
                    return (
                      <label key={v.id} className="check">
                        <input
                          type="checkbox"
                          checked={!userHidden}
                          onChange={() => toggleHiddenView(v.id)}
                        />
                        <span>
                          <strong>{v.label}</strong>{" "}
                          {!hasCap && <span className="badge">No Databricks access</span>}
                          <br />
                          <span className="muted">{v.desc}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="field">
                <span className="label">Unity Catalog visibility</span>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={!!visibility.hideSystemCatalogs}
                    onChange={(e) => setVisibility({ ...visibility, hideSystemCatalogs: e.target.checked })}
                  />
                  <span>
                    <strong>Hide system & sample catalogs</strong>
                    <br />
                    <span className="muted">
                      Hides <span className="mono">system</span>, <span className="mono">samples</span>, and internal
                      catalogs from this workspace&apos;s trees.
                    </span>
                  </span>
                </label>

                {catalogs.length > 0 ? (
                  <div className="ws-cat-picker">
                    <span className="hint">Uncheck catalogs to hide them in this workspace:</span>
                    <div className="ws-cat-grid">
                      {catalogs.map((cat) => {
                        const isHidden = (visibility.hiddenCatalogs ?? []).includes(cat);
                        return (
                          <label key={cat} className="ws-cat-check">
                            <input
                              type="checkbox"
                              checked={!isHidden}
                              onChange={() => toggleHiddenCatalog(cat)}
                            />
                            <span className="mono">{cat}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="field">
                    <label htmlFor="cfg-hidcats">Hidden catalogs</label>
                    <div className="ws-tag-editor">
                      {(visibility.hiddenCatalogs ?? []).map((cat) => (
                        <span key={cat} className="ws-tag-chip mono">
                          {cat}
                          <button
                            type="button"
                            aria-label={`Unhide ${cat}`}
                            onClick={() => toggleHiddenCatalog(cat)}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      <input
                        id="cfg-hidcats"
                        className="ws-tag-input mono"
                        placeholder="Type catalog name and press Enter…"
                        value={hiddenCatDraft}
                        onChange={(e) => setHiddenCatDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === ",") {
                            e.preventDefault();
                            const c = hiddenCatDraft.trim();
                            if (c && !(visibility.hiddenCatalogs ?? []).includes(c)) {
                              setVisibility({
                                ...visibility,
                                hiddenCatalogs: [...(visibility.hiddenCatalogs ?? []), c],
                              });
                            }
                            setHiddenCatDraft("");
                          }
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {error && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
        </div>

        <div className="dialog-foot">
          <div className="ws-config-foot-info muted">
            {Object.keys(ws.meta.attributes ?? {}).length > 0 &&
              Object.entries(ws.meta.attributes ?? {})
                .slice(0, 2)
                .map(([k, v]) => `${formatAttributeLabel(k)}: ${v}`)
                .join(" · ")}
          </div>
          <div className="row">
            <button type="button" className="btn" onClick={props.onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? "Saving…" : "Save changes"}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
