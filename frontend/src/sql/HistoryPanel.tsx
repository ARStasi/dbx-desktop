import { useMemo, useState } from "react";
import type { HistoryEntry } from "../../bindings/dbx-desktop/internal/queries/models";
import { relativeTime, stateLabel } from "../lib";
import { filterHistory, formatDuration, type HistoryStatusFilter } from "./historyFilter";

export function HistoryPanel(props: {
  entries: HistoryEntry[];
  currentFilePath?: string;
  emptyText?: string;
  insertLabel?: string;
  onInsert: (code: string) => void;
  onOpenNewTab?: (code: string) => void;
  onOpenFile?: (path: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<HistoryStatusFilter>("all");
  const [onlyCurrent, setOnlyCurrent] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const filtered = useMemo(
    () =>
      filterHistory(props.entries, {
        query,
        status,
        onlyFilePath: onlyCurrent && props.currentFilePath ? props.currentFilePath : undefined,
      }),
    [props.entries, query, status, onlyCurrent, props.currentFilePath],
  );

  const copyCode = (key: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1400);
  };

  return (
    <div className="side-body hist-panel">
      <div className="hist-controls">
        <input
          type="search"
          className="input small"
          aria-label="Search history"
          placeholder="Search history, errors, files…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="hist-filters">
          {(["all", "succeeded", "failed"] as HistoryStatusFilter[]).map((s) => (
            <button
              key={s}
              type="button"
              className={`tag-pill${status === s ? " active" : ""}`}
              onClick={() => setStatus(s)}
            >
              {s === "all" ? "All" : s === "succeeded" ? "Succeeded" : "Failed"}
            </button>
          ))}
          {props.currentFilePath && (
            <label className="hist-check">
              <input
                type="checkbox"
                checked={onlyCurrent}
                onChange={(e) => setOnlyCurrent(e.target.checked)}
              />
              <span>This file</span>
            </label>
          )}
        </div>
      </div>

      {props.entries.length === 0 ? (
        <div className="tree-note">{props.emptyText ?? "Nothing has been run in this workspace yet."}</div>
      ) : filtered.length === 0 ? (
        <div className="tree-note">No matching runs.</div>
      ) : (
        <ul className="side-list history">
          {filtered.map((h, i) => {
            const key = `${h.time}-${i}`;
            const isOpen = expanded === key;
            const dur = formatDuration(h.durationMs);
            return (
              <li key={key} className="hist-item">
                <button
                  type="button"
                  className="hist-main"
                  onClick={() => setExpanded(isOpen ? null : key)}
                  title="Click to inspect details"
                >
                  <span className="mono stmt">{h.statement}</span>
                  <span className="tree-hint">
                    <span className={h.status === "SUCCEEDED" ? "ok-text" : h.status === "FAILED" ? "bad-text" : ""}>
                      {stateLabel(h.status)}
                    </span>
                    {h.status === "SUCCEEDED" && h.rowCount > 0 ? ` · ${h.rowCount.toLocaleString()} rows` : ""}
                    {dur ? ` · ${dur}` : ""}
                    {h.computeName ? ` · ${h.computeName}` : ""}
                    {" · "}
                    {relativeTime(h.time)}
                  </span>
                  {h.fileName && <span className="hist-source">{h.fileName}</span>}
                  {h.status === "FAILED" && h.error && !isOpen && (
                    <span className="hist-err-preview bad-text">{h.error}</span>
                  )}
                  {h.status === "SUCCEEDED" && h.outputPreview && !isOpen && (
                    <span className="hist-out-preview muted mono">{h.outputPreview}</span>
                  )}
                </button>
                {isOpen && (
                  <div className="hist-detail">
                    <pre className="hist-code mono">{h.statement}</pre>
                    {h.error && <pre className="hist-err mono">{h.error}</pre>}
                    {!h.error && h.outputPreview && <pre className="hist-out mono">{h.outputPreview}</pre>}
                    <div className="hist-actions">
                      <button type="button" className="btn small" onClick={() => props.onInsert(h.statement)}>
                        {props.insertLabel ?? "Insert"}
                      </button>
                      {props.onOpenNewTab && (
                        <button type="button" className="btn small" onClick={() => props.onOpenNewTab!(h.statement)}>
                          New tab
                        </button>
                      )}
                      <button type="button" className="btn small" onClick={() => copyCode(key, h.statement)}>
                        {copiedKey === key ? "Copied" : "Copy"}
                      </button>
                      {props.onOpenFile && h.filePath && h.filePath !== props.currentFilePath && (
                        <button type="button" className="btn small" onClick={() => props.onOpenFile!(h.filePath!)}>
                          Open file
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
