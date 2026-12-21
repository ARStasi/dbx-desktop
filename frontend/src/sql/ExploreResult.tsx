import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../dialogs";
import { SQLService } from "../../bindings/dbx-desktop";
import type { Result } from "../../bindings/dbx-desktop/internal/sqlexec/models";
import { errorText } from "../lib";
import { ResultsGrid, type Selection } from "./ResultsGrid";
import {
  aggregationDraft,
  buildFieldLabels,
  displayCell,
  initialLayout,
  pivotTable,
  project,
  summarize,
  visibleRows,
  type Filter,
  type Layout,
  type Visual,
} from "./explore";
import { drawPlot } from "./plot";
import "./explore.css";

function pretty(value: string) {
  try {
    if (/^\s*[[{]/.test(value)) return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    /* raw text */
  }
  return value;
}

export const ExploreResult = memo(function ExploreResult(props: {
  result: Result;
  layout: Layout;
  onChange: (layout: Layout) => void;
  name: string;
  statement: string;
  startedAt: number;
  origin: string;
  reviewExport?: boolean;
  onDraft?: (sql: string) => void;
  onWorkbook?: () => void;
}) {
  const { result, layout, onChange } = props;
  const cols = result.columns ?? [],
    rows = result.rows ?? [];
  const { view, visual: v } = layout;
  const [selection, select] = useState<Selection>();
  const [inspected, inspect] = useState<string>();
  const [tools, setTools] = useState(false);
  const [column, setColumn] = useState(0);
  const [exportFormat, reviewExport] = useState("");
  const [message, setMessage] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const labels = useMemo(() => buildFieldLabels(cols), [cols]);
  const label = useCallback((i: number) => labels[i] ?? "", [labels]);
  const patch = (change: Partial<Layout>) => {
    select(undefined);
    onChange({ ...layout, ...change });
  };
  const visual = (change: Partial<Visual>) => patch({ visual: { ...v, ...change } });
  const ids = useMemo(
    () =>
      [...layout.pinned, ...cols.map((_, i) => i).filter((i) => !layout.pinned.includes(i))].filter(
        (i) => !layout.hidden.includes(i),
      ),
    [layout.hidden, layout.pinned, cols],
  );
  const deferredSearch = useDeferredValue(layout.search);
  const visible = useMemo(
    () => visibleRows(cols, rows, deferredSearch === layout.search ? layout : { ...layout, search: deferredSearch }),
    [cols, rows, deferredSearch, layout.filters, layout.sort],
  );
  const shown = useMemo(() => project(visible, ids), [visible, ids]);
  const headers = useMemo(() => ids.map((i) => cols[i]), [ids, cols]);
  const filters = [
    layout.search && "Search “" + layout.search + "”",
    ...Object.entries(layout.filters).map(([k, f]) => label(+k) + " " + f.op + " " + f.value),
  ].filter(Boolean);
  const scope = [
    visible.length + " visible / " + rows.length + " returned",
    result.truncated ? "TRUNCATED" : "",
    props.origin,
    new Date(props.startedAt).toISOString(),
    result.durationMs + " ms",
    ...filters,
  ]
    .filter(Boolean)
    .join(" · ");
  const pivot = view === "Pivot";
  const { points, error } = useMemo(
    () => (view === "Grid" ? { points: [], error: "" } : summarize(cols, visible, v, pivot)),
    [cols, visible, view, v],
  );
  const metric =
    v.aggregate === "count"
      ? "Row count"
      : (v.aggregate === "none" ? "" : v.aggregate.toUpperCase() + " ") + label(v.y);
  const title = v.title || metric + " by " + label(v.x);
  useEffect(() => {
    if (canvas.current && !error)
      drawPlot(
        canvas.current,
        points,
        { ...v, title, xLabel: v.xLabel || label(v.x), yLabel: v.yLabel || metric },
        scope,
      );
  }, [points, error, v, scope, title, metric, view]);
  useEffect(() => {
    if (inspected !== undefined) dialog.current?.showModal();
  }, [inspected]);
  const filter = layout.filters[column];
  const setFilter = (value?: Filter) => {
    const filters = { ...layout.filters };
    if (value) filters[column] = value;
    else delete filters[column];
    patch({ filters });
  };
  const draft = useMemo(
    () => (result.truncated && props.onDraft ? aggregationDraft(props.statement, cols, v) : ""),
    [result.truncated, props.onDraft, props.statement, cols, v],
  );
  const copy = async () => {
    if (!selection) return;
    const [a, b] = selection.start,
      [c, d] = selection.end;
    const cells = [headers.map((h) => h.name), ...shown.slice(Math.min(a, c), Math.max(a, c) + 1)];
    const tsv = cells
      .map((r) =>
        r
          .slice(Math.min(b, d), Math.max(b, d) + 1)
          .map((v) => {
            const s = v ?? "";
            return /[\t\n\r"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
          })
          .join("\t"),
      )
      .join("\n");
    try {
      await navigator.clipboard.writeText(tsv);
      setMessage("Copied with headers.");
    } catch (e) {
      setMessage(errorText(e));
    }
  };
  const save = async (choice: string) => {
    const original = choice === "all";
    const format = original ? "csv" : choice;
    try {
      const path = await SQLService.SaveResult(
        props.name.replace(/\.sql$/i, ""),
        format,
        original
          ? {
              headers: cols.map((c) => c.name),
              rows,
              scope:
                "Original returned rows in statement order. Local filters and column changes excluded. View at export: " +
                scope,
            }
          : { headers: ids.map(label), rows: format === "png" ? [] : shown, scope },
        format === "png" ? canvas.current!.toDataURL("image/png").split(",")[1] : "",
      );
      if (path) setMessage("Saved " + path + (format === "csv" ? " and .scope.txt" : ""));
    } catch (e) {
      setMessage(errorText(e));
    }
  };
  const toggle = (list: number[]) => (list.includes(column) ? list.filter((i) => i !== column) : [...list, column]);
  const fields = useMemo(
    () =>
      tools || view !== "Grid"
        ? cols.map((_, i) => (
            <option value={i} key={i}>
              {labels[i] ?? ""}
            </option>
          ))
        : null,
    [tools, view, cols, labels],
  );
  const table = useMemo(() => (pivot ? pivotTable(points) : null), [pivot, points]);
  return (
    <div className="explore-result">
      <div className="explore-bar">
        {(["Grid", "Chart", "Pivot"] as const).map((mode) => (
          <button
            key={mode}
            className="btn small"
            aria-pressed={view === mode}
            onClick={() =>
              patch({
                view: mode,
                visual: mode === "Pivot" && v.aggregate === "none" ? { ...v, aggregate: "count" } : v,
              })
            }
          >
            {mode}
          </button>
        ))}
        <input
          type="search"
          placeholder="Search rows"
          aria-label="Search returned rows"
          value={layout.search}
          onChange={(e) => patch({ search: e.target.value })}
        />
        <button className="btn small" aria-expanded={tools} onClick={() => setTools(!tools)}>
          Columns & filters
        </button>
        <button
          className="btn small"
          onClick={() => {
            patch(initialLayout(cols));
            setColumn(0);
            setTools(false);
          }}
        >
          Reset view
        </button>
        {selection && (
          <button className="btn small" onClick={copy}>
            Copy with headers
          </button>
        )}
        <select
          aria-label="Export results"
          value=""
          onChange={(e) => {
            if (props.reviewExport) reviewExport(e.target.value);
            else save(e.target.value);
          }}
        >
          <option value="" disabled>
            Export…
          </option>
          <option value="csv">Visible CSV + scope</option>
          <option value="xlsx">Visible XLSX</option>
          {view === "Chart" && !error && !!points.length && <option value="png">Chart PNG</option>}
          <option value="all">Original CSV + scope</option>
        </select>
        {props.onWorkbook && (
          <button className="btn small" onClick={props.onWorkbook}>
            Workbook
          </button>
        )}
      </div>
      <div className="explore-scope" role="status" title={scope}>
        {result.truncated && <strong className="badge warn">Truncated</strong>}
        <span>{scope}</span>
        {result.truncated && props.onDraft && (
          <button
            className="link"
            title="New draft without local filters. Review before running."
            onClick={() => props.onDraft?.(draft || props.statement)}
          >
            {draft ? "Draft full aggregation" : "Edit original SQL"}
          </button>
        )}
      </div>
      {message && (
        <div className="explore-scope">
          <span>{message}</span>
          <button className="link" onClick={() => setMessage("")}>
            Dismiss
          </button>
        </div>
      )}
      {tools && (
        <div className="explore-bar">
          <select aria-label="Column" value={column} onChange={(e) => setColumn(+e.target.value)}>
            {fields}
          </select>
          <select
            aria-label="Filter operator"
            value={filter?.op ?? ""}
            onChange={(e) => setFilter(e.target.value ? { op: e.target.value as Filter["op"], value: "" } : undefined)}
          >
            <option value="">No filter</option>
            {["contains", "equals", "null", "not null", "empty", ">", "<"].map((op) => (
              <option key={op}>{op}</option>
            ))}
          </select>
          {filter && !["null", "not null", "empty"].includes(filter.op) && (
            <input
              aria-label="Filter value"
              value={filter.value}
              onChange={(e) => setFilter({ ...filter, value: e.target.value })}
            />
          )}
          <button
            className="btn small"
            disabled={ids.length === 1 && ids[0] === column}
            onClick={() => patch({ hidden: toggle(layout.hidden) })}
          >
            {layout.hidden.includes(column) ? "Show" : "Hide"}
          </button>
          <button className="btn small" onClick={() => patch({ pinned: toggle(layout.pinned) })}>
            {layout.pinned.includes(column) ? "Unpin" : "Pin"}
          </button>
          <span className="muted">Shift-click to extend a range. Double-click to inspect.</span>
        </div>
      )}
      {view === "Grid" ? (
        <ResultsGrid
          columns={headers}
          rows={shown}
          selection={selection}
          onSelect={select}
          onCopy={copy}
          onInspect={inspect}
          pinned={ids.filter((i) => layout.pinned.includes(i)).length}
          widths={ids.map((i) => layout.widths[i])}
          onResize={(i, w) => patch({ widths: { ...layout.widths, [ids[i]]: Math.max(64, Math.min(1200, w)) } })}
          sort={layout.sort && { ...layout.sort, col: ids.indexOf(layout.sort.col) }}
          onSort={(i) =>
            patch({
              sort: { col: ids[i], direction: layout.sort?.col === ids[i] && layout.sort.direction === 1 ? -1 : 1 },
            })
          }
        />
      ) : (
        <div className="explore-body">
          <div className="explore-bar">
            {!pivot && (
              <select
                aria-label="Chart type"
                value={v.kind}
                onChange={(e) =>
                  visual({
                    kind: e.target.value as Visual["kind"],
                    ...(e.target.value === "scatter" ? { aggregate: "none" } : {}),
                  })
                }
              >
                <option value="bar">Bar</option>
                <option value="line">Line</option>
                <option value="scatter">Scatter</option>
              </select>
            )}
            <label>
              {pivot ? "Rows" : "X"}{" "}
              <select value={v.x} onChange={(e) => visual({ x: +e.target.value })}>
                {fields}
              </select>
            </label>
            <label>
              {pivot ? "Columns" : "Group"}{" "}
              <select value={v.group} onChange={(e) => visual({ group: +e.target.value })}>
                <option value={-1}>None</option>
                {fields}
              </select>
            </label>
            <select
              aria-label="Aggregation"
              value={v.aggregate}
              onChange={(e) => visual({ aggregate: e.target.value as Visual["aggregate"] })}
            >
              <option value="count">Count rows</option>
              <option value="sum">Sum</option>
              <option value="avg">Average</option>
              {!pivot && <option value="none">Raw values</option>}
            </select>
            {v.aggregate !== "count" && (
              <label>
                Measure{" "}
                <select value={v.y} onChange={(e) => visual({ y: +e.target.value })}>
                  <option value={-1}>Choose…</option>
                  {fields}
                </select>
              </label>
            )}
            {!pivot &&
              (["title", "xLabel", "yLabel"] as const).map((k, i) => (
                <input
                  key={k}
                  aria-label={["Title", "X label", "Y label"][i]}
                  placeholder={["Chart title", "X label", "Y label"][i]}
                  value={v[k]}
                  onChange={(e) => visual({ [k]: e.target.value })}
                />
              ))}
          </div>
          {error ? (
            <p role="status">{error}</p>
          ) : !points.length ? (
            <p>No matching rows.</p>
          ) : table ? (
            <table>
              <caption>{metric} · visible rows only</caption>
              <thead>
                <tr>
                  <th>{label(v.x)}</th>
                  {table.fields.map((c, i) => (
                    <th key={i}>{displayCell(c)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map(({ x, cells }, i) => (
                  <tr key={i}>
                    <th>{displayCell(x)}</th>
                    {cells.map((n, j) => (
                      <td key={j}>{n ?? "—"}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <>
              <canvas ref={canvas} aria-label={title + " · " + scope} role="img" />
              <details onToggle={(e) => setDetailsOpen(e.currentTarget.open)}>
                <summary>Chart data · visible rows only</summary>
                {detailsOpen && (
                  <table>
                    <thead>
                      <tr>
                        <th>{label(v.x)}</th>
                        {v.group >= 0 && <th>{label(v.group)}</th>}
                        <th>{metric}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {points.map((p, i) => (
                        <tr key={i}>
                          <td>{displayCell(p.x)}</td>
                          {v.group >= 0 && <td>{displayCell(p.group)}</td>}
                          <td>{p.y ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </details>
            </>
          )}
        </div>
      )}
      {!!exportFormat && (
        <ConfirmDialog
          title="Review data export"
          confirmLabel="Choose destination…"
          onClose={() => reviewExport("")}
          onConfirm={() => {
            reviewExport("");
            save(exportFormat);
          }}
        >
          <p>{scope}</p>
          <p>
            {exportFormat === "png"
              ? "The chart includes the displayed labels, data and scope."
              : exportFormat === "all"
                ? "All returned rows and columns will be exported, including hidden and filtered data."
                : "The export includes all visible rows for these columns."}
          </p>
          <pre className="confirm-sql">
            {exportFormat === "png"
              ? title
              : exportFormat === "all"
                ? cols.map((c) => c.name).join(", ")
                : ids.map(label).join(", ")}
          </pre>
        </ConfirmDialog>
      )}
      <dialog ref={dialog} onClose={() => inspect(undefined)}>
        <button className="btn small" onClick={() => dialog.current?.close()}>
          Close
        </button>
        <pre>{pretty(inspected ?? "")}</pre>
      </dialog>
    </div>
  );
});
