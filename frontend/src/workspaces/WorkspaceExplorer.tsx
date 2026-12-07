import { useEffect, useMemo, useRef, useState } from "react";
import { WorkspaceService, type AppStatus, type Workspace } from "../../bindings/dbx-desktop";
import type { ExplorerPrefs } from "../../bindings/dbx-desktop/internal/settings/models";
import { capabilityHas, useAllCapabilities } from "../access/useCapabilities";
import { displayName, shortHost } from "../lib";
import {
  ensureCatalogs,
  ensureSchemas,
  ensureTables,
  ensureVolumes,
  pathKey,
  useCatalogStore,
} from "../sql/catalogStore";
import { qualified } from "../sql/csv";
import { CloudStatusIndicator } from "../status/CloudStatus";
import type { CloudStatusState } from "../status/useCloudStatus";
import { connectMany, connectWorkspace, disconnectWorkspace, useConnections } from "./connectionStore";
import {
  collectAttributeKeys,
  collectGroups,
  collectTags,
  effectiveSecurity,
  filterCatalogsByVisibility,
  filterWorkspaces,
  formatAttributeLabel,
  groupWorkspaces,
  inlineBadges,
  isViewVisible,
  securityBadgeLabel,
  type WorkspaceConnection,
  type WorkspaceView,
} from "./model";

export interface WorkspaceExplorerProps {
  workspaces: Workspace[];
  prefs: ExplorerPrefs;
  primaryProfile: string;
  splitProfile: string;
  activeAppView: string; // "workspace" | "projects" | "profiles" | "status" | "settings"
  workspaceViews: Record<string, WorkspaceView>;
  authEpoch: Record<string, number>;
  cli: AppStatus["cli"] | undefined;
  cloudStatus: CloudStatusState;
  onUpdatePrefs: (patch: Partial<ExplorerPrefs>) => void;
  onOpenWorkspace: (ws: Workspace, view?: WorkspaceView, opts?: { inSplit?: boolean }) => void;
  onOpenTableInSQL: (ws: Workspace, sql: string, inSplit?: boolean) => void;
  onOpenVolumePath: (ws: Workspace, volumePath: string, inSplit?: boolean) => void;
  onToggleExpand: (ws: Workspace) => void;
  onConfigure: (ws: Workspace) => void;
  onSignIn: (ws: Workspace) => void;
  onAddWorkspace: () => void;
  onOpenAppView: (view: "projects" | "profiles" | "status" | "settings") => void;
  onWorkspaceMutated: () => void;
}

/** Compact live catalog subtree rendered inside an expanded workspace node in the explorer. */
function ExplorerCatalogTree(props: {
  workspace: Workspace;
  authEpoch: number;
  includeVolumes: boolean;
  onOpenTable: (sql: string, inSplit: boolean) => void;
  onOpenVolume: (path: string, inSplit: boolean) => void;
}) {
  const { workspace, authEpoch, includeVolumes } = props;
  const profile = workspace.profile.name;
  const snap = useCatalogStore(profile, authEpoch);
  const [openCatalogs, setOpenCatalogs] = useState<Record<string, boolean>>({});
  const [openSchemas, setOpenSchemas] = useState<Record<string, boolean>>({});

  useEffect(() => {
    ensureCatalogs(profile, authEpoch);
  }, [profile, authEpoch]);

  const visibleCatalogs = useMemo(
    () => filterCatalogsByVisibility(snap.all.items, snap.prefs.visible, workspace.meta.visibility),
    [snap.all.items, snap.prefs.visible, workspace.meta.visibility],
  );

  if (snap.all.state === "loading" && visibleCatalogs.length === 0) {
    return <div className="exp-tree-note">Loading catalogs…</div>;
  }
  if (snap.all.state === "error") {
    return <div className="exp-tree-note err" title={snap.all.error}>Catalogs unavailable</div>;
  }
  if (visibleCatalogs.length === 0) {
    return <div className="exp-tree-note">No visible catalogs</div>;
  }

  return (
    <div className="exp-cat-list">
      {visibleCatalogs.map((cat) => {
        const catOpen = !!openCatalogs[cat];
        const schLoad = snap.schemas[cat];
        return (
          <div key={cat} className="exp-cat-node">
            <button
              type="button"
              className="exp-sub-btn exp-cat-btn"
              onClick={() => {
                const next = !catOpen;
                setOpenCatalogs((m) => ({ ...m, [cat]: next }));
                if (next) ensureSchemas(profile, authEpoch, cat);
              }}
            >
              <span className="exp-chev" aria-hidden="true">{catOpen ? "▾" : "▸"}</span>
              <span className="exp-cat-icon" aria-hidden="true">◫</span>
              <span className="exp-sub-label mono">{cat}</span>
            </button>
            {catOpen && (
              <div className="exp-cat-children">
                {schLoad?.state === "loading" && <div className="exp-tree-note">Loading…</div>}
                {schLoad?.state === "error" && <div className="exp-tree-note err">Failed</div>}
                {schLoad?.state === "ready" && schLoad.items.length === 0 && (
                  <div className="exp-tree-note">Empty</div>
                )}
                {(schLoad?.items ?? []).map((sch) => {
                  const sk = pathKey(cat, sch);
                  const schOpen = !!openSchemas[sk];
                  const tblLoad = snap.tables[sk];
                  const volLoad = snap.volumes[sk];
                  return (
                    <div key={sk} className="exp-schema-node">
                      <button
                        type="button"
                        className="exp-sub-btn exp-schema-btn"
                        onClick={() => {
                          const next = !schOpen;
                          setOpenSchemas((m) => ({ ...m, [sk]: next }));
                          if (next) {
                            ensureTables(profile, authEpoch, cat, sch);
                            if (includeVolumes) ensureVolumes(profile, authEpoch, cat, sch);
                          }
                        }}
                      >
                        <span className="exp-chev" aria-hidden="true">{schOpen ? "▾" : "▸"}</span>
                        <span className="exp-sub-label mono">{sch}</span>
                      </button>
                      {schOpen && (
                        <div className="exp-leaf-list">
                          {tblLoad?.state === "loading" && <div className="exp-tree-note">Loading…</div>}
                          {(tblLoad?.items ?? []).map((t) => (
                            <button
                              key={`t:${t.name}`}
                              type="button"
                              className="exp-sub-btn exp-leaf-btn"
                              title={`Query ${t.fullName} (Shift+click for split pane)`}
                              onClick={(e) =>
                                props.onOpenTable(
                                  `SELECT *\nFROM ${qualified(cat, sch, t.name)}\nLIMIT 100;`,
                                  e.shiftKey,
                                )
                              }
                            >
                              <span className="exp-leaf-kind" aria-hidden="true">
                                {t.type.toUpperCase().includes("VIEW") ? "V" : "T"}
                              </span>
                              <span className="exp-sub-label mono">{t.name}</span>
                            </button>
                          ))}
                          {includeVolumes &&
                            (volLoad?.items ?? []).map((v) => (
                              <button
                                key={`v:${v.name}`}
                                type="button"
                                className="exp-sub-btn exp-leaf-btn"
                                title={`Browse ${v.rootPath} (Shift+click for split pane)`}
                                onClick={(e) => props.onOpenVolume(v.rootPath, e.shiftKey)}
                              >
                                <span className="exp-leaf-kind vol" aria-hidden="true">F</span>
                                <span className="exp-sub-label mono">{v.name}</span>
                              </button>
                            ))}
                          {tblLoad?.state === "ready" &&
                            tblLoad.items.length === 0 &&
                            (!includeVolumes || (volLoad?.state === "ready" && volLoad.items.length === 0)) && (
                              <div className="exp-tree-note">No objects</div>
                            )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function WorkspaceExplorer(props: WorkspaceExplorerProps) {
  const connections = useConnections();
  const allCaps = useAllCapabilities();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "connected" | "pinned">("all");
  const [selectedTag, setSelectedTag] = useState("");
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [catalogOpenByWs, setCatalogOpenByWs] = useState<Record<string, boolean>>({});
  const [dragProfile, setDragProfile] = useState<string | null>(null);
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!customizeOpen) return;
    const onDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        setCustomizeOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [customizeOpen]);

  const selectable = useMemo(
    () => props.workspaces.filter((w) => !w.profile.isAccount),
    [props.workspaces],
  );
  const visibleCount = useMemo(
    () => selectable.filter((w) => props.prefs.showHidden || !w.meta.hidden).length,
    [selectable, props.prefs.showHidden],
  );
  const connectedCount = useMemo(
    () => selectable.filter((w) => connections[w.profile.name]?.status === "connected").length,
    [selectable, connections],
  );
  const attrKeys = useMemo(() => collectAttributeKeys(selectable), [selectable]);
  const allTags = useMemo(() => collectTags(selectable), [selectable]);
  const existingGroups = useMemo(
    () => collectGroups(selectable, props.prefs.customGroups),
    [selectable, props.prefs.customGroups],
  );

  const filtered = useMemo(
    () =>
      filterWorkspaces(
        selectable,
        {
          query,
          tag: selectedTag,
          statusFilter,
          showHidden: !!props.prefs.showHidden,
        },
        connections,
      ),
    [selectable, query, selectedTag, statusFilter, props.prefs.showHidden, connections],
  );

  const groupBy = props.prefs.groupBy || "group";
  const sortBy = props.prefs.sortBy || "name";
  const groups = useMemo(
    () => groupWorkspaces(filtered, groupBy, sortBy, connections, props.prefs.customGroups),
    [filtered, groupBy, sortBy, connections, props.prefs.customGroups],
  );
  const collapsedSet = useMemo(() => new Set(props.prefs.collapsedGroups ?? []), [props.prefs.collapsedGroups]);

  const toggleGroupCollapse = (id: string) => {
    const next = new Set(collapsedSet);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    props.onUpdatePrefs({ collapsedGroups: [...next] });
  };

  const handleAddCustomGroup = () => {
    const clean = newGroupName.trim();
    if (!clean) return;
    const cur = props.prefs.customGroups ?? [];
    if (!cur.some((g) => g.toLowerCase() === clean.toLowerCase())) {
      props.onUpdatePrefs({ customGroups: [...cur, clean], groupBy: "group" });
    }
    setNewGroupName("");
  };

  const handleDropIntoGroup = async (targetGroupId: string, groupValue: string | undefined) => {
    setDragOverGroup(null);
    if (!dragProfile) return;
    const profile = dragProfile;
    setDragProfile(null);
    if (groupBy === "group" && groupValue !== undefined) {
      await WorkspaceService.AssignGroup([profile], groupValue);
      props.onWorkspaceMutated();
    } else if (groupBy.startsWith("attr:") && groupValue !== undefined) {
      const key = groupBy.slice("attr:".length);
      const ws = selectable.find((w) => w.profile.name === profile);
      if (!ws) return;
      const nextAttrs = { ...(ws.meta.attributes ?? {}) };
      if (groupValue) nextAttrs[key] = groupValue;
      else delete nextAttrs[key];
      await WorkspaceService.UpdateMeta(profile, { ...ws.meta, attributes: nextAttrs });
      props.onWorkspaceMutated();
    } else if (targetGroupId.startsWith("sec:")) {
      // No-op for security drag to prevent accidental policy downgrade.
    }
  };

  const handleConnectAll = () => {
    const targets = selectable
      .filter((w) => !w.meta.hidden && !w.meta.manualConnect)
      .map((w) => w.profile.name);
    connectMany(targets, true).catch(() => {});
  };

  const toggleBadgeAttr = (key: string) => {
    const cur = props.prefs.badgeAttributes ?? [];
    const next = cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key];
    props.onUpdatePrefs({ badgeAttributes: next });
  };

  const statusTitle = (conn: WorkspaceConnection | undefined, ws: Workspace): string => {
    const st = conn?.status ?? "disconnected";
    if (st === "connected") return `Connected${conn?.user ? ` as ${conn.user}` : ""}`;
    if (st === "connecting") return "Connecting…";
    if (st === "expired") return `Sign-in expired: ${conn?.error || "reauthenticate"}`;
    if (st === "error") return `Connection error: ${conn?.error || ""}`;
    return ws.meta.manualConnect ? "Disconnected (manual connect)" : "Disconnected";
  };

  const canDropGroups = groupBy === "group" || groupBy.startsWith("attr:");

  return (
    <nav className={`rail explorer ${props.prefs.density === "compact" ? "compact" : ""}`} aria-label="Workspace explorer">
      <div className="exp-head">
        <div className="exp-head-title">
          <span className="rail-title">Workspaces</span>
          {visibleCount > 0 && (
            <span className="exp-count" title={`${connectedCount} of ${visibleCount} connected`}>
              {connectedCount}/{visibleCount}
            </span>
          )}
        </div>
        <div className="exp-head-actions">
          <button
            type="button"
            className="exp-icon-btn"
            title="Connect all auto-connect workspaces"
            aria-label="Connect all workspaces"
            onClick={handleConnectAll}
          >
            ↻
          </button>
          <div className="exp-pop-wrap" ref={popRef}>
            <button
              type="button"
              className={`exp-icon-btn${customizeOpen ? " active" : ""}`}
              title="Customize grouping, sorting, and display"
              aria-label="Customize explorer view"
              aria-expanded={customizeOpen}
              onClick={() => setCustomizeOpen((o) => !o)}
            >
              ⊞
            </button>
            {customizeOpen && (
              <div className="exp-popover" role="dialog" aria-label="Explorer display options">
                <div className="exp-pop-section">
                  <label htmlFor="exp-groupby">Group by</label>
                  <select
                    id="exp-groupby"
                    className="exp-select"
                    value={groupBy}
                    onChange={(e) => props.onUpdatePrefs({ groupBy: e.target.value })}
                  >
                    <option value="group">Custom group</option>
                    <option value="none">None (flat list)</option>
                    <option value="status">Connection status</option>
                    <option value="security">Security level</option>
                    <option value="auth">Authentication method</option>
                    {attrKeys.length > 0 && (
                      <optgroup label="Classification attributes">
                        {attrKeys.map((k) => (
                          <option key={k} value={`attr:${k}`}>
                            {formatAttributeLabel(k)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>

                <div className="exp-pop-section">
                  <label htmlFor="exp-sortby">Sort by</label>
                  <select
                    id="exp-sortby"
                    className="exp-select"
                    value={sortBy}
                    onChange={(e) => props.onUpdatePrefs({ sortBy: e.target.value })}
                  >
                    <option value="name">Name (A–Z)</option>
                    <option value="recent">Recently used</option>
                    <option value="host">Host URL</option>
                    <option value="manual">Manual order</option>
                  </select>
                </div>

                <div className="exp-pop-section">
                  <span className="exp-pop-label">Density</span>
                  <div className="exp-seg">
                    <button
                      type="button"
                      className={props.prefs.density !== "compact" ? "active" : ""}
                      onClick={() => props.onUpdatePrefs({ density: "comfortable" })}
                    >
                      Comfortable
                    </button>
                    <button
                      type="button"
                      className={props.prefs.density === "compact" ? "active" : ""}
                      onClick={() => props.onUpdatePrefs({ density: "compact" })}
                    >
                      Compact
                    </button>
                  </div>
                </div>

                <div className="exp-pop-section">
                  <span className="exp-pop-label">Display fields</span>
                  <label className="exp-toggle">
                    <input
                      type="checkbox"
                      checked={props.prefs.showHost}
                      onChange={(e) => props.onUpdatePrefs({ showHost: e.target.checked })}
                    />
                    <span>Show host URL</span>
                  </label>
                  <label className="exp-toggle">
                    <input
                      type="checkbox"
                      checked={props.prefs.showStatus}
                      onChange={(e) => props.onUpdatePrefs({ showStatus: e.target.checked })}
                    />
                    <span>Show connection status</span>
                  </label>
                  <label className="exp-toggle">
                    <input
                      type="checkbox"
                      checked={props.prefs.showAuth}
                      onChange={(e) => props.onUpdatePrefs({ showAuth: e.target.checked })}
                    />
                    <span>Show auth method</span>
                  </label>
                  <label className="exp-toggle">
                    <input
                      type="checkbox"
                      checked={!!props.prefs.showHidden}
                      onChange={(e) => props.onUpdatePrefs({ showHidden: e.target.checked })}
                    />
                    <span>Show hidden workspaces</span>
                  </label>
                </div>

                {attrKeys.length > 0 && (
                  <div className="exp-pop-section">
                    <span className="exp-pop-label">Inline attribute badges</span>
                    <div className="exp-pill-wrap">
                      {attrKeys.map((k) => {
                        const on = (props.prefs.badgeAttributes ?? []).includes(k);
                        return (
                          <button
                            key={k}
                            type="button"
                            className={`exp-mini-pill${on ? " active" : ""}`}
                            onClick={() => toggleBadgeAttr(k)}
                          >
                            {formatAttributeLabel(k)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="exp-pop-section">
                  <span className="exp-pop-label">New custom group</span>
                  <div className="exp-group-add">
                    <input
                      className="exp-mini-input"
                      placeholder="Group name…"
                      value={newGroupName}
                      onChange={(e) => setNewGroupName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddCustomGroup();
                        }
                      }}
                    />
                    <button type="button" className="exp-mini-btn" onClick={handleAddCustomGroup}>
                      Add
                    </button>
                  </div>
                  {existingGroups.length > 0 && (
                    <div className="exp-pop-hint">Drag workspaces onto group headers to reorganize.</div>
                  )}
                </div>
              </div>
            )}
          </div>
          <button
            type="button"
            className="exp-icon-btn"
            title="Add workspace"
            aria-label="Add workspace"
            onClick={props.onAddWorkspace}
          >
            ＋
          </button>
        </div>
      </div>

      {selectable.length > 0 && (
        <div className="exp-search-wrap">
          <input
            type="search"
            className="exp-search"
            placeholder="Filter workspaces, tags, attrs…"
            aria-label="Filter workspaces"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="exp-filter-pills">
            {(["all", "connected", "pinned"] as const).map((f) => (
              <button
                key={f}
                type="button"
                className={`exp-mini-pill${statusFilter === f && !selectedTag ? " active" : ""}`}
                onClick={() => {
                  setStatusFilter(f);
                  setSelectedTag("");
                }}
              >
                {f === "all" ? "All" : f === "connected" ? "Live" : "Pinned"}
              </button>
            ))}
            {allTags.slice(0, 4).map((t) => (
              <button
                key={t}
                type="button"
                className={`exp-mini-pill${selectedTag === t ? " active" : ""}`}
                onClick={() => setSelectedTag((cur) => (cur === t ? "" : t))}
              >
                #{t}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="rail-list exp-tree">
        {groups.map((grp) => {
          const isCollapsed = collapsedSet.has(grp.id);
          const groupConnCount = grp.workspaces.filter(
            (w) => connections[w.profile.name]?.status === "connected",
          ).length;

          return (
            <div
              key={grp.id}
              className={`exp-group${dragOverGroup === grp.id ? " drag-over" : ""}`}
              onDragOver={
                canDropGroups
                  ? (e) => {
                      e.preventDefault();
                      setDragOverGroup(grp.id);
                    }
                  : undefined
              }
              onDragLeave={() => dragOverGroup === grp.id && setDragOverGroup(null)}
              onDrop={
                canDropGroups
                  ? (e) => {
                      e.preventDefault();
                      handleDropIntoGroup(grp.id, grp.groupValue);
                    }
                  : undefined
              }
            >
              {grp.label && (
                <button
                  type="button"
                  className="exp-group-head"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleGroupCollapse(grp.id)}
                >
                  <span className="exp-chev" aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>
                  <span className="exp-group-name">{grp.label}</span>
                  <span className="exp-group-count">
                    {groupConnCount > 0 ? `${groupConnCount}/` : ""}
                    {grp.workspaces.length}
                  </span>
                </button>
              )}

              {!isCollapsed && (
                <div className="exp-group-items">
                  {grp.workspaces.length === 0 && (
                    <div className="exp-tree-note">Drop a workspace here</div>
                  )}
                  {grp.workspaces.map((ws) => {
                    const profile = ws.profile.name;
                    const conn = connections[profile];
                    const status = conn?.status ?? "disconnected";
                    const sec = effectiveSecurity(ws.meta);
                    const secBadge = securityBadgeLabel(sec, ws.meta.prod);
                    const badges = inlineBadges(ws, props.prefs.badgeAttributes, groupBy);
                    const expanded = !!ws.meta.navigation?.expanded;
                    const isPrimary = props.activeAppView === "workspace" && props.primaryProfile === profile;
                    const isSplit = props.activeAppView === "workspace" && props.splitProfile === profile;
                    const currentWsView = props.workspaceViews[profile] ?? (ws.meta.navigation?.lastView as WorkspaceView) ?? "overview";
                    const caps = allCaps[profile]?.caps;
                    const hasCap = (id: string, optIn = false) => capabilityHas(caps, id, optIn);
                    const canSQL = isViewVisible(ws, "sql", hasCap);
                    const canNotebooks = isViewVisible(ws, "notebooks", hasCap);
                    const canVolumes = isViewVisible(ws, "volumes", hasCap);
                    const canInsights = isViewVisible(ws, "insights", hasCap);
                    const catsOpen = !!catalogOpenByWs[profile];

                    return (
                      <div
                        key={profile}
                        className={`exp-ws-node${isPrimary ? " primary" : ""}${isSplit ? " split" : ""}${ws.meta.hidden ? " is-hidden" : ""}`}
                        draggable={canDropGroups}
                        onDragStart={() => setDragProfile(profile)}
                        onDragEnd={() => {
                          setDragProfile(null);
                          setDragOverGroup(null);
                        }}
                      >
                        <div className="exp-ws-row">
                          <button
                            type="button"
                            className="exp-expand-btn"
                            aria-label={expanded ? `Collapse ${displayName(ws)}` : `Expand ${displayName(ws)}`}
                            aria-expanded={expanded}
                            onClick={() => props.onToggleExpand(ws)}
                          >
                            {expanded ? "▾" : "▸"}
                          </button>

                          <button
                            type="button"
                            className="exp-ws-main"
                            aria-current={isPrimary ? "true" : undefined}
                            title={`${displayName(ws)} — ${shortHost(ws.profile.host)} (${statusTitle(conn, ws)})`}
                            onClick={(e) => props.onOpenWorkspace(ws, undefined, { inSplit: e.shiftKey })}
                          >
                            <span
                              className="exp-dot-wrap"
                              title={statusTitle(conn, ws)}
                            >
                              <span
                                className="dot"
                                style={{ ["--dot" as string]: ws.meta.color }}
                                aria-hidden="true"
                              />
                              {props.prefs.showStatus && (
                                <span className={`exp-status-pip ${status}`} aria-hidden="true" />
                              )}
                            </span>

                            <span className="exp-ws-text">
                              <span className="exp-ws-line1">
                                <span className="name">{displayName(ws)}</span>
                                {ws.meta.pinned && (
                                  <span className="exp-pin" title="Pinned" aria-label="Pinned">★</span>
                                )}
                                {isSplit && <span className="exp-pane-tag">Split</span>}
                                {secBadge && (
                                  <span className={`badge ${sec.readOnly ? "ro" : sec.level === "elevated" ? "warn" : "prod"}`}>
                                    {secBadge}
                                  </span>
                                )}
                              </span>

                              {props.prefs.density !== "compact" && (props.prefs.showHost || badges.length > 0 || props.prefs.showAuth) && (
                                <span className="exp-ws-line2">
                                  {props.prefs.showHost && (
                                    <span className="exp-host mono">{shortHost(ws.profile.host)}</span>
                                  )}
                                  {badges.map((b) => (
                                    <span key={`${b.key}:${b.value}`} className="exp-attr-pill" title={`${formatAttributeLabel(b.key)}: ${b.value}`}>
                                      {b.value}
                                    </span>
                                  ))}
                                  {props.prefs.showAuth && (
                                    <span className="exp-attr-pill">
                                      {ws.profile.hasToken ? "PAT" : ws.profile.authType === "databricks-cli" ? "OAuth" : ws.profile.authType}
                                    </span>
                                  )}
                                </span>
                              )}
                            </span>
                          </button>

                          <div className="exp-ws-actions">
                            <button
                              type="button"
                              className="exp-row-btn"
                              title="Open side-by-side in split view"
                              aria-label={`Open ${displayName(ws)} in split view`}
                              onClick={(e) => {
                                e.stopPropagation();
                                props.onOpenWorkspace(ws, undefined, { inSplit: true });
                              }}
                            >
                              ◫
                            </button>
                            <button
                              type="button"
                              className="exp-row-btn"
                              title={status === "connected" ? "Disconnect" : "Connect"}
                              aria-label={status === "connected" ? `Disconnect ${displayName(ws)}` : `Connect ${displayName(ws)}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (status === "connected") disconnectWorkspace(profile);
                                else connectWorkspace(profile, true);
                              }}
                            >
                              {status === "connected" ? "●" : "○"}
                            </button>
                            <button
                              type="button"
                              className="exp-row-btn"
                              title="Configure workspace"
                              aria-label={`Configure ${displayName(ws)}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                props.onConfigure(ws);
                              }}
                            >
                              ⚙
                            </button>
                          </div>
                        </div>

                        {expanded && (
                          <div className="exp-subtree">
                            {(status === "expired" || status === "error") && (
                              <div className="exp-conn-alert">
                                <span title={conn?.error}>
                                  {status === "expired" ? "Session expired" : "Connection error"}
                                </span>
                                {ws.profile.authType === "databricks-cli" && status === "expired" ? (
                                  <button type="button" className="exp-inline-link" onClick={() => props.onSignIn(ws)}>
                                    Sign in
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="exp-inline-link"
                                    onClick={() => connectWorkspace(profile, true)}
                                  >
                                    Retry
                                  </button>
                                )}
                              </div>
                            )}

                            <div className="exp-view-links">
                              {(
                                [
                                  ["overview", "Overview", true],
                                  ["sql", "SQL", canSQL],
                                  ["notebooks", "Notebooks", canNotebooks],
                                  ["volumes", "Volumes", canVolumes],
                                  ["insights", "Insights", canInsights],
                                ] as [WorkspaceView, string, boolean][]
                              )
                                .filter(([, , shown]) => shown)
                                .map(([vid, label]) => (
                                  <button
                                    key={vid}
                                    type="button"
                                    className={`exp-sub-btn${(isPrimary || isSplit) && currentWsView === vid ? " active" : ""}`}
                                    title={`Open ${displayName(ws)} · ${label} (Shift+click for split pane)`}
                                    onClick={(e) => props.onOpenWorkspace(ws, vid, { inSplit: e.shiftKey })}
                                  >
                                    <span className="exp-sub-label">{label}</span>
                                  </button>
                                ))}

                              {(canSQL || canVolumes) && (
                                <div className="exp-catalogs-branch">
                                  <button
                                    type="button"
                                    className="exp-sub-btn"
                                    aria-expanded={catsOpen}
                                    onClick={() => {
                                      const next = !catsOpen;
                                      setCatalogOpenByWs((m) => ({ ...m, [profile]: next }));
                                      if (next && status !== "connected") {
                                        connectWorkspace(profile).catch(() => {});
                                      }
                                    }}
                                  >
                                    <span className="exp-chev" aria-hidden="true">{catsOpen ? "▾" : "▸"}</span>
                                    <span className="exp-sub-label">Catalogs</span>
                                  </button>
                                  {catsOpen && (
                                    <ExplorerCatalogTree
                                      workspace={ws}
                                      authEpoch={props.authEpoch[profile] ?? 0}
                                      includeVolumes={canVolumes}
                                      onOpenTable={(sql, inSplit) => props.onOpenTableInSQL(ws, sql, inSplit)}
                                      onOpenVolume={(p, inSplit) => props.onOpenVolumePath(ws, p, inSplit)}
                                    />
                                  )}
                                </div>
                              )}
                            </div>

                            {conn?.user && (
                              <div className="exp-sub-meta" title={conn.user}>
                                {conn.user}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}

        {selectable.length > 0 && filtered.length === 0 && (
          <div className="exp-empty">
            <div>No matching workspaces.</div>
            <button
              type="button"
              className="exp-inline-link"
              onClick={() => {
                setQuery("");
                setSelectedTag("");
                setStatusFilter("all");
              }}
            >
              Clear filters
            </button>
          </div>
        )}

        <button type="button" className="rail-item subtle" onClick={props.onAddWorkspace}>
          <span aria-hidden="true">＋</span>
          <span className="name">Add workspace</span>
        </button>
      </div>

      <div className="rail-spacer" />
      <button
        type="button"
        className="rail-item"
        aria-current={props.activeAppView === "projects" ? "true" : undefined}
        onClick={() => props.onOpenAppView("projects")}
        title="Local Databricks Projects, Asset Bundles, Git & Stage-Gated Promotion"
      >
        <span aria-hidden="true">◩</span>
        <span className="name">Projects & Deploy</span>
      </button>
      <CloudStatusIndicator
        state={props.cloudStatus}
        active={props.activeAppView === "status"}
        onOpen={() => props.onOpenAppView("status")}
      />
      <button
        type="button"
        className="rail-item"
        aria-current={props.activeAppView === "profiles" ? "true" : undefined}
        onClick={() => props.onOpenAppView("profiles")}
      >
        <span className="name">Manage workspaces</span>
      </button>
      <button
        type="button"
        className="rail-item"
        aria-current={props.activeAppView === "settings" ? "true" : undefined}
        onClick={() => props.onOpenAppView("settings")}
      >
        <span className="name">Settings</span>
      </button>
      <div className="rail-foot">
        {props.cli ? (props.cli.found ? `Databricks CLI ${props.cli.version || ""}` : "Databricks CLI not found") : "\u00a0"}
      </div>
    </nav>
  );
}
