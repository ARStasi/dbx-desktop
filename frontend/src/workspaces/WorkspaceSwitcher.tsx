import { useEffect, useMemo, useRef, useState } from "react";
import type { Workspace } from "../../bindings/dbx-desktop";
import { displayName, shortHost } from "../lib";
import { useConnections } from "./connectionStore";
import { effectiveSecurity, filterWorkspaces, securityBadgeLabel, sortWorkspaces } from "./model";

export interface WorkspaceSwitcherProps {
  workspace: Workspace;
  workspaces: Workspace[];
  slot: "primary" | "split";
  otherPaneProfile?: string;
  showHidden?: boolean;
  onSelect: (ws: Workspace) => void;
  onOpenInSplit?: (ws: Workspace) => void;
  onConfigure: (ws: Workspace) => void;
  onAddWorkspace?: () => void;
}

export function WorkspaceSwitcher(props: WorkspaceSwitcherProps) {
  const { workspace: ws, workspaces, slot } = props;
  const connections = useConnections();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const selectable = useMemo(
    () =>
      sortWorkspaces(
        workspaces.filter((w) => !w.profile.isAccount && (props.showHidden || !w.meta.hidden)),
        "name",
      ),
    [workspaces, props.showHidden],
  );

  const filtered = useMemo(() => {
    if (!query.trim()) return selectable;
    return filterWorkspaces(
      selectable,
      { query, tag: "", statusFilter: "all", showHidden: !!props.showHidden },
      connections,
    );
  }, [selectable, query, props.showHidden, connections]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const focusTimer = setTimeout(() => {
      if (selectable.length >= 5) searchRef.current?.focus();
    }, 0);
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, selectable.length]);

  const sec = effectiveSecurity(ws.meta);
  const secBadge = securityBadgeLabel(sec, ws.meta.prod);
  const canSwitch = selectable.length > 1;
  const host = shortHost(ws.profile.host);

  return (
    <div className="ws-switcher" ref={wrapRef}>
      <button
        type="button"
        className={`ws-switcher-trigger${open ? " open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={`${displayName(ws)}${host ? ` — ${host}` : ""}${canSwitch ? " (click to switch workspace)" : ""}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="dot" aria-hidden="true" />
        <span className="ws-switcher-name">{displayName(ws)}</span>
        {secBadge && (
          <span className={`badge ${sec.readOnly ? "ro" : sec.level === "elevated" ? "warn" : "prod"}`}>
            {sec.readOnly ? "RO" : secBadge}
          </span>
        )}
        <span className="ws-switcher-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {open && (
        <div className="ws-switcher-menu" role="dialog" aria-label={`Switch ${slot} workspace`}>
          {selectable.length >= 5 && (
            <div className="ws-switcher-search-wrap">
              <input
                ref={searchRef}
                type="search"
                className="ws-switcher-search"
                placeholder="Switch workspace…"
                aria-label="Filter workspaces"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}

          <div className="ws-switcher-list" role="listbox" aria-label="Workspaces">
            {filtered.length === 0 ? (
              <div className="ws-switcher-empty">No matching workspaces</div>
            ) : (
              filtered.map((item) => {
                const p = item.profile.name;
                const isCurrent = p === ws.profile.name;
                const isOther = p === props.otherPaneProfile;
                const itemSec = effectiveSecurity(item.meta);
                const itemBadge = securityBadgeLabel(itemSec, item.meta.prod);
                const conn = connections[p];
                const isLive = conn?.status === "connected";
                const isErr = conn?.status === "expired" || conn?.status === "error";

                return (
                  <div
                    key={p}
                    className={`ws-switcher-row${isCurrent ? " active" : ""}`}
                    role="option"
                    aria-selected={isCurrent}
                  >
                    <button
                      type="button"
                      className="ws-switcher-item"
                      onClick={() => {
                        setOpen(false);
                        props.onSelect(item);
                      }}
                    >
                      <span
                        className="dot"
                        style={{ ["--dot" as string]: item.meta.color || "var(--border)" }}
                        aria-hidden="true"
                      />
                      <span className="ws-switcher-item-text">
                        <span className="ws-switcher-item-title">
                          <span className="ws-switcher-item-name">{displayName(item)}</span>
                          {itemBadge && (
                            <span
                              className={`badge ${itemSec.readOnly ? "ro" : itemSec.level === "elevated" ? "warn" : "prod"}`}
                            >
                              {itemSec.readOnly ? "RO" : itemBadge}
                            </span>
                          )}
                        </span>
                        {(item.meta.group || shortHost(item.profile.host)) && (
                          <span className="ws-switcher-item-sub">
                            {item.meta.group ? item.meta.group : shortHost(item.profile.host)}
                          </span>
                        )}
                      </span>
                      {isLive && <span className="ws-live-pip connected" title="Connected" aria-label="Connected" />}
                      {isErr && <span className="ws-live-pip error" title={conn?.error || "Needs sign-in"} aria-label="Needs attention" />}
                      {isCurrent && (
                        <span className="ws-switcher-check" aria-hidden="true">
                          ✓
                        </span>
                      )}
                      {!isCurrent && isOther && <span className="ws-switcher-tag">Other pane</span>}
                    </button>

                    {!isCurrent && slot === "primary" && props.onOpenInSplit && (
                      <button
                        type="button"
                        className="ws-switcher-split-btn"
                        title={`Open ${displayName(item)} side-by-side`}
                        aria-label={`Open ${displayName(item)} in split view`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpen(false);
                          props.onOpenInSplit?.(item);
                        }}
                      >
                        ◫
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          <div className="ws-switcher-foot">
            <div className="ws-switcher-meta">
              <span className="mono" title={ws.profile.host}>
                {host || ws.profile.name}
              </span>
              {ws.meta.group && <span className="muted"> · {ws.meta.group}</span>}
            </div>
            <div className="ws-switcher-foot-actions">
              <button
                type="button"
                className="ws-switcher-link"
                onClick={() => {
                  setOpen(false);
                  props.onConfigure(ws);
                }}
              >
                Configure
              </button>
              {props.onAddWorkspace && (
                <button
                  type="button"
                  className="ws-switcher-link"
                  onClick={() => {
                    setOpen(false);
                    props.onAddWorkspace?.();
                  }}
                >
                  + Add workspace
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
