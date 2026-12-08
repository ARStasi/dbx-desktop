import { useEffect, useMemo, useRef, useState } from "react";
import { WorkspaceService, type Workspace } from "../bindings/dbx-desktop";
import { authLabel, displayName, shortHost } from "./lib";
import { connectWorkspace, disconnectWorkspace, useConnections } from "./workspaces/connectionStore";
import {
  collectGroups,
  effectiveSecurity,
  formatAttributeLabel,
  securityBadgeLabel,
} from "./workspaces/model";

export function Profiles(props: {
  workspaces: Workspace[];
  customGroups?: string[] | null;
  configPath: string;
  cliReady: boolean;
  onAdd: () => void;
  onEdit: (ws: Workspace) => void;
  onRemove: (ws: Workspace) => void;
  onSignIn: (ws: Workspace) => void;
  onSwitchToOAuth: (ws: Workspace) => void;
  onSetDefault: (ws: Workspace) => void;
  onOpenWorkspace?: (ws: Workspace, inSplit?: boolean) => void;
  onReload?: () => void;
}) {
  const connections = useConnections();
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [bulkGroup, setBulkGroup] = useState("");
  const [busy, setBusy] = useState(false);
  const [openMenuProfile, setOpenMenuProfile] = useState<string | null>(null);
  const menuWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenuProfile) return;
    const onDown = (e: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setOpenMenuProfile(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenuProfile(null);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [openMenuProfile]);

  const groups = useMemo(
    () => collectGroups(props.workspaces, props.customGroups),
    [props.workspaces, props.customGroups],
  );
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return props.workspaces;
    return props.workspaces.filter((ws) => {
      const hay = [
        ws.profile.name,
        ws.meta.nickname,
        ws.profile.host,
        ws.meta.group ?? "",
        ws.meta.description ?? "",
        ...(ws.meta.tags ?? []),
        ...Object.entries(ws.meta.attributes ?? {}).flatMap(([k, v]) => [k, v ?? ""]),
      ];
      return hay.some((h) => h.toLowerCase().includes(q));
    });
  }, [props.workspaces, search]);

  const toggleSelect = (name: string) => {
    setSelected((cur) => (cur.includes(name) ? cur.filter((x) => x !== name) : [...cur, name]));
  };

  const applyBulkGroup = async () => {
    if (selected.length === 0) return;
    setBusy(true);
    try {
      await WorkspaceService.AssignGroup(selected, bulkGroup.trim());
      setSelected([]);
      setBulkGroup("");
      props.onReload?.();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Workspaces &amp; profiles</h1>
          <p className="muted">
            Profiles are stored in <span className="mono">{props.configPath}</span>, shared with the Databricks CLI and
            SDKs. Organization, defaults, security, and visibility live in app settings.
          </p>
        </div>
        <button className="btn primary" onClick={props.onAdd}>
          Add workspace
        </button>
      </div>

      {props.workspaces.length > 0 && (
        <div className="profiles-toolbar">
          <input
            type="search"
            className="input"
            placeholder="Filter by name, host, group, tag, or attribute…"
            aria-label="Filter workspaces"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {selected.length > 0 && (
            <div className="row">
              <input
                className="input"
                style={{ width: 180 }}
                list="bulk-groups"
                placeholder="Group name (empty = ungroup)"
                value={bulkGroup}
                onChange={(e) => setBulkGroup(e.target.value)}
              />
              <datalist id="bulk-groups">
                {groups.map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
              <button className="btn small primary" disabled={busy} onClick={applyBulkGroup}>
                Assign group ({selected.length})
              </button>
              <button className="btn small" onClick={() => setSelected([])}>
                Clear
              </button>
            </div>
          )}
        </div>
      )}

      <div className="card profiles-card">
        {filtered.length === 0 ? (
          <div className="empty">{props.workspaces.length === 0 ? "No profiles yet." : "No matching profiles."}</div>
        ) : (
          <ul className="list profiles">
            {filtered.map((ws) => {
              const p = ws.profile;
              const oauth = p.authType === "databricks-cli";
              const conn = connections[p.name];
              const status = conn?.status ?? "disconnected";
              const sec = effectiveSecurity(ws.meta);
              const secLabel = securityBadgeLabel(sec, ws.meta.prod);
              const attrs = Object.entries(ws.meta.attributes ?? {}).filter(([, v]) => !!v);
              const checked = selected.includes(p.name);
              const menuOpen = openMenuProfile === p.name;

              const subtitleParts = [
                shortHost(p.host) || "No host set",
                !p.hasToken ? authLabel(p.authType) : "",
                conn?.user || "",
              ].filter(Boolean);

              return (
                <li key={p.name}>
                  {!p.isAccount && (
                    <input
                      type="checkbox"
                      aria-label={`Select ${displayName(ws)}`}
                      checked={checked}
                      onChange={() => toggleSelect(p.name)}
                    />
                  )}
                  <div className="grow">
                    <div className="row">
                      <span className="dot" style={{ ["--dot" as string]: ws.meta.color }} aria-hidden="true" />
                      <strong>{displayName(ws)}</strong>
                      {ws.meta.nickname && ws.meta.nickname !== p.name && (
                        <span className="muted mono" style={{ fontSize: 12 }}>
                          {p.name}
                        </span>
                      )}
                      {!p.isAccount && status !== "disconnected" && (
                        <span
                          className={`ws-live-pip ${status}`}
                          title={status === "connected" ? `Connected${conn?.user ? ` as ${conn.user}` : ""}` : status}
                        />
                      )}
                      {secLabel && (
                        <span className={`badge ${sec.readOnly ? "ro" : sec.level === "elevated" ? "warn" : "prod"}`}>
                          {secLabel}
                        </span>
                      )}
                      {p.isDefault && (
                        <span className="badge" title="The CLI uses this profile when none is named">
                          CLI default
                        </span>
                      )}
                      {ws.meta.hidden && <span className="badge">Hidden</span>}
                      {p.isAccount && <span className="badge">Account</span>}
                      {p.hasToken && (
                        <span className="badge warn" title="A token is stored in plain text in the config file">
                          Plain-text token
                        </span>
                      )}
                    </div>
                    <div className="sub mono">{subtitleParts.join(" · ")}</div>
                    {(ws.meta.group || attrs.length > 0 || (ws.meta.tags?.length ?? 0) > 0) && (
                      <div className="ws-dir-meta">
                        {ws.meta.group && <span className="ws-attr-chip">{ws.meta.group}</span>}
                        {attrs.map(([k, v]) => (
                          <span key={k} className="ws-attr-chip">
                            {formatAttributeLabel(k)}: {v}
                          </span>
                        ))}
                        {(ws.meta.tags ?? []).map((t) => (
                          <span key={t} className="ws-attr-chip">
                            #{t}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="row actions">
                    {!p.isAccount && props.onOpenWorkspace && (
                      <button className="btn small" onClick={() => props.onOpenWorkspace?.(ws, false)}>
                        Open
                      </button>
                    )}
                    {p.hasToken && (
                      <button className="btn small" disabled={!props.cliReady} onClick={() => props.onSwitchToOAuth(ws)}>
                        Switch to OAuth
                      </button>
                    )}
                    <button className="btn small" onClick={() => props.onEdit(ws)}>
                      Configure
                    </button>
                    <div className="profiles-menu-wrap" ref={menuOpen ? menuWrapRef : undefined}>
                      <button
                        type="button"
                        className="btn small"
                        aria-label={`More actions for ${displayName(ws)}`}
                        aria-expanded={menuOpen}
                        onClick={() => setOpenMenuProfile(menuOpen ? null : p.name)}
                      >
                        ⋯
                      </button>
                      {menuOpen && (
                        <div className="profiles-menu" role="menu">
                          {!p.isAccount && props.onOpenWorkspace && (
                            <button
                              type="button"
                              role="menuitem"
                              className="exp-ctx-item"
                              onClick={() => {
                                setOpenMenuProfile(null);
                                props.onOpenWorkspace?.(ws, true);
                              }}
                            >
                              Open in split view
                            </button>
                          )}
                          {!p.isAccount && (
                            <button
                              type="button"
                              role="menuitem"
                              className="exp-ctx-item"
                              onClick={() => {
                                setOpenMenuProfile(null);
                                if (status === "connected") disconnectWorkspace(p.name);
                                else connectWorkspace(p.name, true);
                              }}
                            >
                              {status === "connected" ? "Disconnect" : status === "connecting" ? "Connecting…" : "Connect"}
                            </button>
                          )}
                          {oauth && (
                            <button
                              type="button"
                              role="menuitem"
                              className="exp-ctx-item"
                              disabled={!props.cliReady}
                              onClick={() => {
                                setOpenMenuProfile(null);
                                props.onSignIn(ws);
                              }}
                            >
                              Sign in again
                            </button>
                          )}
                          {!p.isDefault && (
                            <button
                              type="button"
                              role="menuitem"
                              className="exp-ctx-item"
                              onClick={() => {
                                setOpenMenuProfile(null);
                                props.onSetDefault(ws);
                              }}
                            >
                              Make CLI default
                            </button>
                          )}
                          <div className="exp-ctx-sep" />
                          <button
                            type="button"
                            role="menuitem"
                            className="exp-ctx-item danger"
                            onClick={() => {
                              setOpenMenuProfile(null);
                              props.onRemove(ws);
                            }}
                          >
                            Remove workspace…
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
