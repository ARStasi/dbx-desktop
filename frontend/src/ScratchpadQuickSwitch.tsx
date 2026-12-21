import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { DesktopService, type Workspace } from "../bindings/dbx-desktop";
import type { File as ScratchFile } from "../bindings/dbx-desktop/internal/queries/models";
import { enabled } from "./shared/features";
import { Modal } from "./dialogs";
import { displayName, relativeTime, shortHost } from "./lib";
import { useConnections } from "./workspaces/connectionStore";
import { effectiveSecurity, filterWorkspaces, securityBadgeLabel, sortWorkspaces } from "./workspaces/model";

type QuickKindFilter = "all" | "workspaces" | "sql" | "notebook" | "script";

type Command = { label: string; kind: string; run: () => void };
type QuickEntry =
  { kind: "command"; command: Command } | { kind: "workspace"; ws: Workspace } | { kind: "file"; file: ScratchFile };

export function ScratchpadQuickSwitch(props: {
  profile: string;
  canSQL: boolean;
  canNotebooks: boolean;
  commands: Command[];
  workspaces?: Workspace[];
  showHidden?: boolean;
  onClose: () => void;
  onSelect: (file: ScratchFile) => void;
  onSelectWorkspace?: (ws: Workspace, opts?: { inSplit?: boolean }) => void;
}) {
  const connections = useConnections();
  const [query, setQuery] = useState("");
  const [allTags, setAllTags] = useState<string[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [kindFilter, setKindFilter] = useState<QuickKindFilter>("all");
  const [rawItems, setRawItems] = useState<ScratchFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const selectableWorkspaces = useMemo(
    () =>
      sortWorkspaces(
        (props.workspaces ?? []).filter((w) => !w.profile.isAccount && (props.showHidden || !w.meta.hidden)),
        "recent",
      ),
    [props.workspaces, props.showHidden],
  );
  const hasMultiWorkspaces = selectableWorkspaces.length > 1 && !!props.onSelectWorkspace;

  useEffect(() => {
    DesktopService.AllScratchpadTags(props.profile)
      .then((t) => setAllTags(t ?? []))
      .catch(() => {});
  }, [props.profile]);

  const x1 = enabled("X1");

  useEffect(() => {
    let live = true;
    const fetchQuery = x1 ? "" : query;
    const t = setTimeout(
      () => {
        DesktopService.SearchAllScratchpads(props.profile, fetchQuery, selectedTags)
          .then((res) => {
            if (!live) return;
            setRawItems(res ?? []);
            setCursor(0);
            setLoading(false);
          })
          .catch(() => live && setLoading(false));
      },
      fetchQuery ? 90 : 0,
    );
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [props.profile, x1 ? "" : query, selectedTags, x1]);

  const items = useMemo(() => {
    if (!x1) return rawItems;
    const term = query.trim().toLowerCase();
    if (!term) return rawItems;
    return rawItems.filter(
      (file) =>
        file.name.toLowerCase().includes(term) ||
        file.tags?.some((tag) => tag.toLowerCase().includes(term)),
    );
  }, [rawItems, x1, query]);

  useEffect(() => {
    if (x1) setCursor(0);
  }, [x1, query]);

  const matchedWorkspaces = useMemo(() => {
    if (!hasMultiWorkspaces) return [];
    if (selectedTags.length > 0 && kindFilter !== "workspaces") return [];
    if (kindFilter !== "all" && kindFilter !== "workspaces") return [];
    const list = query.trim()
      ? filterWorkspaces(
          selectableWorkspaces,
          { query, tag: "", statusFilter: "all", showHidden: !!props.showHidden },
          connections,
        )
      : selectableWorkspaces;
    // In "all" with empty query, keep workspaces concise so scratchpads stay visible too.
    if (kindFilter === "all" && !query.trim()) {
      return list.slice(0, 5);
    }
    return list;
  }, [hasMultiWorkspaces, selectedTags.length, kindFilter, query, selectableWorkspaces, props.showHidden, connections]);

  const visibleFiles = useMemo(() => {
    if (kindFilter === "workspaces") return [];
    return items.filter((f) => {
      const k = f.kind || "sql";
      if (!props.canNotebooks && k !== "sql") return false;
      if (!props.canSQL && k === "sql") return false;
      if (kindFilter !== "all" && k !== kindFilter) return false;
      return true;
    });
  }, [items, kindFilter, props.canSQL, props.canNotebooks]);

  const entries = useMemo<QuickEntry[]>(() => {
    const out: QuickEntry[] = [];
    for (const ws of matchedWorkspaces) out.push({ kind: "workspace", ws });
    if (kindFilter === "all" && !selectedTags.length) {
      const term = query.trim().toLowerCase();
      for (const command of props.commands) {
        if ((term || command.kind !== "View") && (command.kind + " " + command.label).toLowerCase().includes(term))
          out.push({ kind: "command", command });
      }
    }
    for (const file of visibleFiles) out.push({ kind: "file", file });
    return out;
  }, [matchedWorkspaces, visibleFiles, props.commands, query, kindFilter, selectedTags]);

  useEffect(() => {
    if (cursor >= entries.length) setCursor(Math.max(0, entries.length - 1));
  }, [entries.length, cursor]);

  const activateEntry = (entry: QuickEntry, inSplit = false) => {
    if (entry.kind === "command") {
      props.onClose();
      entry.command.run();
    } else if (entry.kind === "workspace") {
      props.onSelectWorkspace?.(entry.ws, { inSplit });
    } else {
      props.onSelect(entry.file);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (entries.length > 0) setCursor((c) => (c + 1) % entries.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (entries.length > 0) setCursor((c) => (c - 1 + entries.length) % entries.length);
    } else if (e.key === "Enter" && entries[cursor]) {
      e.preventDefault();
      activateEntry(entries[cursor], e.shiftKey);
    }
  };

  const filterTabs: { id: QuickKindFilter; label: string }[] = [
    { id: "all", label: "All" },
    ...(hasMultiWorkspaces ? [{ id: "workspaces" as const, label: "Workspaces" }] : []),
    ...(props.canSQL ? [{ id: "sql" as const, label: "SQL" }] : []),
    ...(props.canNotebooks
      ? [
          { id: "notebook" as const, label: "Notebooks" },
          { id: "script" as const, label: "Scripts" },
        ]
      : []),
  ];

  return (
    <Modal title={hasMultiWorkspaces ? "Quick jump" : "Search scratchpads"} onClose={props.onClose}>
      <div className="dialog-body quick-switch" onKeyDown={onKeyDown}>
        <input
          ref={inputRef}
          type="search"
          className="input"
          autoFocus
          placeholder={
            hasMultiWorkspaces
              ? "Jump to a workspace, SQL query, notebook, or script…"
              : "Search SQL queries, Python scripts, notebooks, tags, or code…"
          }
          aria-label={hasMultiWorkspaces ? "Quick jump" : "Search scratchpads"}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="qs-filters">
          <div className="scratch-kind-tabs" role="group" aria-label="Filter by type">
            {filterTabs.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`tag-pill${kindFilter === t.id ? " active" : ""}`}
                onClick={() => setKindFilter(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
          {allTags.length > 0 && kindFilter !== "workspaces" && (
            <div className="scratch-tags">
              {allTags.map((t) => {
                const on = selectedTags.includes(t);
                return (
                  <button
                    key={t}
                    type="button"
                    className={`tag-pill${on ? " active" : ""}`}
                    aria-pressed={on}
                    onClick={() => setSelectedTags((xs) => (xs.includes(t) ? xs.filter((x) => x !== t) : [...xs, t]))}
                  >
                    #{t}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="qs-list-wrap">
          {loading && matchedWorkspaces.length === 0 ? (
            <div className="tree-note">Searching…</div>
          ) : entries.length === 0 ? (
            <div className="tree-note" role="status">
              No matching results found.
            </div>
          ) : (
            <ul className="qs-list" role="listbox" aria-label="Quick jump matches">
              {entries.map((entry, idx) => {
                const isFirstFileAfterWs = entry.kind === "file" && idx > 0 && entries[idx - 1].kind === "workspace";
                const isFirstWs = entry.kind === "workspace" && idx === 0 && visibleFiles.length > 0;

                if (entry.kind === "workspace") {
                  const ws = entry.ws;
                  const p = ws.profile.name;
                  const isCurrent = p === props.profile;
                  const sec = effectiveSecurity(ws.meta);
                  const secBadge = securityBadgeLabel(sec, ws.meta.prod);
                  const conn = connections[p];
                  return (
                    <li key={`ws:${p}`} role="option" aria-selected={idx === cursor}>
                      {isFirstWs && <div className="qs-group-label">Workspaces</div>}
                      <button
                        type="button"
                        className={`qs-item${idx === cursor ? " active" : ""}`}
                        onMouseEnter={() => setCursor(idx)}
                        onClick={(e) => activateEntry(entry, e.shiftKey)}
                      >
                        <span className="scratch-row-top">
                          <span
                            className="dot"
                            style={{ ["--dot" as string]: ws.meta.color || "var(--border)" }}
                            aria-hidden="true"
                          />
                          <span className="tree-name">{displayName(ws)}</span>
                          {secBadge && (
                            <span
                              className={`badge ${sec.readOnly ? "ro" : sec.level === "elevated" ? "warn" : "prod"}`}
                            >
                              {sec.readOnly ? "RO" : secBadge}
                            </span>
                          )}
                          {isCurrent && <span className="qs-current-tag">Current</span>}
                          <span className="tree-hint">
                            {ws.meta.group || shortHost(ws.profile.host)}
                            {conn?.status === "connected" ? " · Live" : ""}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                }

                if (entry.kind === "command") {
                  const { command } = entry;
                  return (
                    <li key={command.kind + command.label} role="option" aria-selected={idx === cursor}>
                      <button
                        className={`qs-item${idx === cursor ? " active" : ""}`}
                        onMouseEnter={() => setCursor(idx)}
                        onClick={() => activateEntry(entry)}
                      >
                        <span className="scratch-row-top">
                          <span className="tag-mini">{command.kind}</span>
                          <span className="tree-name">{command.label}</span>
                          <span className="tree-hint">{props.profile}</span>
                        </span>
                      </button>
                    </li>
                  );
                }
                const f = entry.file;
                const kind = f.kind || "sql";
                const label = kind === "sql" ? "SQL" : kind === "script" ? "PY" : "NB";
                const tags = f.tags ?? [];
                return (
                  <li key={`f:${f.path}`} role="option" aria-selected={idx === cursor}>
                    {isFirstFileAfterWs && <div className="qs-group-label">Scratchpads</div>}
                    <button
                      type="button"
                      className={`qs-item${idx === cursor ? " active" : ""}`}
                      onMouseEnter={() => setCursor(idx)}
                      onClick={() => activateEntry(entry)}
                    >
                      <span className="scratch-row-top">
                        <span className={`kind-pill kind-${kind}`}>{label}</span>
                        <span className="tree-name">{f.name}</span>
                        <span className="tree-hint">{relativeTime(f.modified)}</span>
                      </span>
                      {tags.length > 0 && (
                        <span className="scratch-row-tags">
                          {tags.map((t) => (
                            <span key={t} className="tag-mini">
                              #{t}
                            </span>
                          ))}
                        </span>
                      )}
                      {f.snippet && <span className="scratch-snippet mono">{f.snippet}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
      <div className="dialog-foot">
        <span className="muted qs-hint">
          ↑↓ navigate · Enter open{hasMultiWorkspaces ? " · Shift+Enter split" : ""} · Esc close
        </span>
        <span className="toolbar-gap" />
        <button type="button" className="btn" onClick={props.onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}
