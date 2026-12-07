import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { File as QueryFile } from "../../bindings/dbx-desktop/internal/queries/models";
import { relativeTime } from "../lib";
import { nextSelection } from "./selection";
import { WsIcon } from "./WorkspaceFiles";

/**
 * The header that says where a side panel's files live: Scratch drafts on
 * this computer, or Workspace files in Databricks.
 */
export function PlaceBanner(props: {
  kind: "scratch" | "workspace";
  title: string;
  detail: string;
  detailTitle?: string;
  onReveal?: () => void;
  children: ReactNode;
}) {
  return (
    <header className={`place place-${props.kind}`}>
      <div className="place-head">
        <WsIcon kind={props.kind === "scratch" ? "computer" : "cloud"} className="place-icon" />
        <strong>{props.title}</strong>
        <span
          className={`place-detail mono${props.kind === "scratch" ? " path" : ""}`}
          title={props.detailTitle ?? props.detail}
        >
          <bdi>{props.detail}</bdi>
        </span>
        {props.onReveal && (
          <button
            type="button"
            className="icon-btn small"
            title="Reveal folder in file manager"
            aria-label="Reveal folder in file manager"
            onClick={props.onReveal}
          >
            <WsIcon kind="folder" />
          </button>
        )}
      </div>
      <p className="place-hint">{props.children}</p>
    </header>
  );
}

/** Compact inline tag editor for the active scratchpad. */
export function TagBar(props: {
  tags: string[];
  allTags: string[];
  onChange: (nextTags: string[]) => void;
  disabled?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useRef(`tag-suggestions-${Math.random().toString(36).slice(2, 8)}`).current;

  useEffect(() => {
    if (adding) inputRef.current?.focus();
  }, [adding]);

  const commit = (e?: FormEvent) => {
    e?.preventDefault();
    const parts = draft
      .split(/[,\s]+/)
      .map((s) => s.trim().replace(/^#+/, "").toLowerCase())
      .filter(Boolean);
    if (parts.length > 0) {
      const merged = Array.from(new Set([...props.tags, ...parts])).sort();
      props.onChange(merged);
    }
    setDraft("");
    setAdding(false);
  };

  const remove = (tag: string) => {
    props.onChange(props.tags.filter((t) => t !== tag));
  };

  const suggestions = props.allTags.filter((t) => !props.tags.includes(t));

  return (
    <div className="tag-bar" aria-label="Scratchpad tags">
      <WsIcon kind="tag" className="tag-bar-icon" />
      {props.tags.map((t) => (
        <span key={t} className="tag-chip">
          <span>#{t}</span>
          {!props.disabled && (
            <button
              type="button"
              className="tag-chip-x"
              aria-label={`Remove tag ${t}`}
              onClick={() => remove(t)}
            >
              ×
            </button>
          )}
        </span>
      ))}
      {!props.disabled &&
        (adding ? (
          <form className="tag-add-form" onSubmit={commit}>
            <input
              ref={inputRef}
              className="tag-input"
              list={listId}
              placeholder="tag name…"
              aria-label="Add tag"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => commit()}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setDraft("");
                  setAdding(false);
                }
              }}
            />
            <datalist id={listId}>
              {suggestions.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </form>
        ) : (
          <button type="button" className="tag-add-btn" onClick={() => setAdding(true)}>
            ＋ Add tag
          </button>
        ))}
    </div>
  );
}

const modKey = navigator.userAgent.includes("Mac") ? "⌘" : "Ctrl";

/** The Scratch side panel: local files with search, tag filters, rename, reveal, and multi-select delete. */
export function ScratchPanel(props: {
  files: QueryFile[];
  /** Path of the file in the active tab. */
  current?: string;
  onOpen: (path: string) => void;
  onDelete: (paths: string[]) => void;
  onRename?: (path: string, newName: string) => void | Promise<void>;
  onReveal?: (path: string) => void;
  searchQuery?: string;
  onSearchChange?: (q: string) => void;
  allTags?: string[];
  activeTags?: string[];
  onToggleTag?: (tag: string) => void;
  onClearTags?: () => void;
  showKindFilter?: boolean;
  kindFilter?: "all" | "notebook" | "script";
  onKindFilterChange?: (kind: "all" | "notebook" | "script") => void;
  /** Extension stripped when preselecting filename during inline rename (default .sql). */
  ext?: string;
  /** Shown when there are no files. */
  empty?: string;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const anchor = useRef<string | null>(null);
  const allBox = useRef<HTMLInputElement>(null);

  const visibleFiles =
    props.showKindFilter && props.kindFilter && props.kindFilter !== "all"
      ? props.files.filter((f) => (f.kind || "notebook") === props.kindFilter)
      : props.files;

  const order = visibleFiles.map((f) => f.path);

  // Forget selected files that are gone, for example after a delete.
  const orderKey = order.join("\n");
  useEffect(() => {
    const present = new Set(orderKey ? orderKey.split("\n") : []);
    setSelected((s) => {
      const kept = [...s].filter((p) => present.has(p));
      return kept.length === s.size ? s : new Set(kept);
    });
    if (anchor.current && !present.has(anchor.current)) anchor.current = null;
  }, [orderKey]);

  const count = selected.size;
  const all = count > 0 && count === order.length;
  useEffect(() => {
    if (allBox.current) allBox.current.indeterminate = count > 0 && !all;
  }, [count, all]);

  const toggle = (path: string, shift: boolean) => {
    const from = anchor.current;
    setSelected((s) => nextSelection(order, s, from, path, shift));
    if (!shift || !from) anchor.current = path;
  };

  const onRowClick = (e: MouseEvent, path: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || count > 0) {
      e.preventDefault();
      toggle(path, e.shiftKey);
      return;
    }
    props.onOpen(path);
  };

  const commitInlineRename = () => {
    if (!renaming) return;
    const { path, value } = renaming;
    setRenaming(null);
    const trimmed = value.trim();
    const orig = visibleFiles.find((f) => f.path === path);
    if (!trimmed || !orig || trimmed === orig.name) return;
    props.onRename?.(path, trimmed);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "INPUT" && (target as HTMLInputElement).type !== "checkbox") return;
    if ((e.key === "Delete" || e.key === "Backspace") && count > 0) {
      e.preventDefault();
      props.onDelete(order.filter((p) => selected.has(p)));
    } else if (e.key === "Escape" && count > 0) {
      e.preventDefault();
      setSelected(new Set());
    } else if (e.key.toLowerCase() === "a" && (e.metaKey || e.ctrlKey) && order.length > 0) {
      e.preventDefault();
      setSelected(new Set(order));
    } else if (e.key === "F2" && props.onRename) {
      const targetPath = count === 1 ? [...selected][0] : props.current;
      const f = visibleFiles.find((x) => x.path === targetPath);
      if (f) {
        e.preventDefault();
        setRenaming({ path: f.path, value: f.name });
      }
    }
  };

  const hasFilter =
    Boolean(props.searchQuery?.trim()) ||
    Boolean(props.activeTags && props.activeTags.length > 0) ||
    Boolean(props.showKindFilter && props.kindFilter && props.kindFilter !== "all");
  const allTags = props.allTags ?? [];
  const activeTags = props.activeTags ?? [];
  const ext = (props.ext ?? ".sql").toLowerCase();

  return (
    <div className="scratch" onKeyDown={onKeyDown}>
      {(props.onSearchChange || allTags.length > 0 || props.showKindFilter) && (
        <div className="scratch-filters">
          {props.onSearchChange && (
            <input
              type="search"
              className="input small"
              aria-label="Search scratch files"
              placeholder="Search names, tags, content…"
              value={props.searchQuery ?? ""}
              onChange={(e) => props.onSearchChange!(e.target.value)}
            />
          )}
          {props.showKindFilter && props.onKindFilterChange && (
            <div className="scratch-kind-tabs" role="group" aria-label="Filter by type">
              {(["all", "notebook", "script"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`tag-pill${(props.kindFilter ?? "all") === k ? " active" : ""}`}
                  onClick={() => props.onKindFilterChange!(k)}
                >
                  {k === "all" ? "All" : k === "notebook" ? "Notebooks" : "Scripts"}
                </button>
              ))}
            </div>
          )}
          {allTags.length > 0 && props.onToggleTag && (
            <div className="scratch-tags" aria-label="Filter by tag">
              {allTags.map((t) => {
                const on = activeTags.includes(t);
                return (
                  <button
                    key={t}
                    type="button"
                    className={`tag-pill${on ? " active" : ""}`}
                    aria-pressed={on}
                    onClick={() => props.onToggleTag!(t)}
                  >
                    #{t}
                  </button>
                );
              })}
              {activeTags.length > 0 && props.onClearTags && (
                <button type="button" className="link tag-clear" onClick={props.onClearTags}>
                  Clear
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {visibleFiles.length === 0 ? (
        <div className="tree-note">
          {hasFilter
            ? "No scratch files match this filter."
            : (props.empty ?? "No scratch queries yet. Use ＋ above the editor to start one.")}
        </div>
      ) : (
        <>
          <div className={`scratch-bar${count ? " selecting" : ""}`}>
            <input
              ref={allBox}
              type="checkbox"
              aria-label={all ? "Clear selection" : "Select all scratch files"}
              title={all ? "Clear selection" : `Select all (${modKey}A)`}
              checked={all}
              onChange={() => setSelected(all ? new Set() : new Set(order))}
            />
            {count > 0 ? (
              <>
                <span className="scratch-count">{count} selected</span>
                <span className="toolbar-gap" />
                <button type="button" className="btn small" onClick={() => setSelected(new Set())}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn small danger"
                  onClick={() => props.onDelete(order.filter((p) => selected.has(p)))}
                >
                  Delete
                </button>
              </>
            ) : (
              <span className="muted scratch-count">
                {order.length} {order.length === 1 ? "file" : "files"} · {modKey}-click to select
              </span>
            )}
          </div>
          <ul className="side-list scratch-list" aria-multiselectable="true" aria-label="Scratch files">
            {visibleFiles.map((f) => {
              const on = selected.has(f.path);
              const isRenaming = renaming?.path === f.path;
              const tags = f.tags ?? [];
              return (
                <li key={f.path} className={on ? "selected" : undefined}>
                  <input
                    type="checkbox"
                    className="scratch-check"
                    aria-label={`Select ${f.name}`}
                    checked={on}
                    onChange={() => {}}
                    onClick={(e) => toggle(f.path, e.shiftKey)}
                  />
                  {isRenaming ? (
                    <input
                      className="scratch-rename-input"
                      autoFocus
                      aria-label={`Rename ${f.name}`}
                      value={renaming.value}
                      onChange={(e) => setRenaming({ path: f.path, value: e.target.value })}
                      onFocus={(e) => {
                        const dot = e.target.value.toLowerCase().lastIndexOf(ext);
                        e.target.setSelectionRange(0, dot > 0 ? dot : e.target.value.length);
                      }}
                      onBlur={commitInlineRename}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitInlineRename();
                        if (e.key === "Escape") setRenaming(null);
                      }}
                    />
                  ) : (
                    <button
                      className="scratch-row-btn"
                      onClick={(e) => onRowClick(e, f.path)}
                      aria-current={f.path === props.current ? "true" : undefined}
                      aria-pressed={count > 0 ? on : undefined}
                      title={f.path}
                    >
                      <span className="scratch-row-top">
                        {props.showKindFilter && (
                          <span className={`kind-pill kind-${f.kind === "script" ? "script" : "notebook"}`}>
                            {f.kind === "script" ? "PY" : "NB"}
                          </span>
                        )}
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
                  )}
                  {!isRenaming && (
                    <span className="scratch-row-acts">
                      {props.onRename && (
                        <button
                          type="button"
                          className="icon-btn scratch-act"
                          title={`Rename ${f.name} (F2)`}
                          aria-label={`Rename ${f.name}`}
                          onClick={() => setRenaming({ path: f.path, value: f.name })}
                        >
                          <WsIcon kind="rename" />
                        </button>
                      )}
                      {props.onReveal && (
                        <button
                          type="button"
                          className="icon-btn scratch-act"
                          title={`Reveal ${f.name} in file manager`}
                          aria-label={`Reveal ${f.name}`}
                          onClick={() => props.onReveal!(f.path)}
                        >
                          <WsIcon kind="folder" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn scratch-del"
                        title={`Delete ${f.name}`}
                        aria-label={`Delete ${f.name}`}
                        onClick={() => props.onDelete([f.path])}
                      >
                        <WsIcon kind="trash" />
                      </button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}
