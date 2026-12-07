import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { DesktopService } from "../bindings/dbx-desktop";
import type { File as ScratchFile } from "../bindings/dbx-desktop/internal/queries/models";
import { Modal } from "./dialogs";
import { relativeTime } from "./lib";

export function ScratchpadQuickSwitch(props: {
  profile: string;
  canSQL: boolean;
  onClose: () => void;
  onSelect: (file: ScratchFile) => void;
}) {
  const [query, setQuery] = useState("");
  const [allTags, setAllTags] = useState<string[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [kindFilter, setKindFilter] = useState<"all" | "sql" | "notebook" | "script">("all");
  const [items, setItems] = useState<ScratchFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    DesktopService.AllScratchpadTags(props.profile)
      .then((t) => setAllTags(t ?? []))
      .catch(() => {});
  }, [props.profile]);

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      DesktopService.SearchAllScratchpads(props.profile, query, selectedTags)
        .then((res) => {
          if (!live) return;
          setItems(res ?? []);
          setCursor(0);
          setLoading(false);
        })
        .catch(() => live && setLoading(false));
    }, query ? 90 : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [props.profile, query, selectedTags]);

  const visible = items.filter((f) => {
    const k = f.kind || "sql";
    if (!props.canSQL && k === "sql") return false;
    if (kindFilter !== "all" && k !== kindFilter) return false;
    return true;
  });

  useEffect(() => {
    if (cursor >= visible.length) setCursor(Math.max(0, visible.length - 1));
  }, [visible.length, cursor]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (visible.length > 0) setCursor((c) => (c + 1) % visible.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (visible.length > 0) setCursor((c) => (c - 1 + visible.length) % visible.length);
    } else if (e.key === "Enter" && visible[cursor]) {
      e.preventDefault();
      props.onSelect(visible[cursor]);
    }
  };

  return (
    <Modal title="Search scratchpads" onClose={props.onClose}>
      <div className="dialog-body quick-switch" onKeyDown={onKeyDown}>
        <input
          ref={inputRef}
          type="search"
          className="input"
          autoFocus
          placeholder="Search SQL queries, Python scripts, notebooks, tags, or code…"
          aria-label="Search scratchpads"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="qs-filters">
          <div className="scratch-kind-tabs" role="group" aria-label="Filter by type">
            {(props.canSQL ? (["all", "sql", "notebook", "script"] as const) : (["all", "notebook", "script"] as const)).map((k) => (
              <button
                key={k}
                type="button"
                className={`tag-pill${kindFilter === k ? " active" : ""}`}
                onClick={() => setKindFilter(k)}
              >
                {k === "all" ? "All" : k === "sql" ? "SQL" : k === "notebook" ? "Notebooks" : "Scripts"}
              </button>
            ))}
          </div>
          {allTags.length > 0 && (
            <div className="scratch-tags">
              {allTags.map((t) => {
                const on = selectedTags.includes(t);
                return (
                  <button
                    key={t}
                    type="button"
                    className={`tag-pill${on ? " active" : ""}`}
                    aria-pressed={on}
                    onClick={() =>
                      setSelectedTags((xs) => (xs.includes(t) ? xs.filter((x) => x !== t) : [...xs, t]))
                    }
                  >
                    #{t}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="qs-list-wrap">
          {loading ? (
            <div className="tree-note">Searching…</div>
          ) : visible.length === 0 ? (
            <div className="tree-note">No matching scratchpads found.</div>
          ) : (
            <ul className="qs-list" role="listbox" aria-label="Scratchpad matches">
              {visible.map((f, idx) => {
                const kind = f.kind || "sql";
                const label = kind === "sql" ? "SQL" : kind === "script" ? "PY" : "NB";
                const tags = f.tags ?? [];
                return (
                  <li key={f.path} role="option" aria-selected={idx === cursor}>
                    <button
                      type="button"
                      className={`qs-item${idx === cursor ? " active" : ""}`}
                      onMouseEnter={() => setCursor(idx)}
                      onClick={() => props.onSelect(f)}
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
        <span className="muted qs-hint">↑↓ to navigate · Enter to open · Esc to close</span>
        <span className="toolbar-gap" />
        <button type="button" className="btn" onClick={props.onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}
