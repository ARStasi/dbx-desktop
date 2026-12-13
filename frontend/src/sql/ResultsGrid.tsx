import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Column } from "../../bindings/dbx-desktop/internal/sqlexec/models";

type Row = (string | null)[] | null;

const ROW_H = 26;
const HEAD_H = 30;
const NUM_W = 56;
const OVERSCAN = 12;

/** Column widths from the header and a sample of rows, in pixels. */
function measure(columns: Column[], rows: Row[]): number[] {
  const sample = rows.slice(0, 200);
  return columns.map((c, i) => {
    // The header shows the name and the type side by side.
    let chars = c.name.length + c.type.length * 0.8 + 1;
    for (const r of sample) {
      const v = r?.[i];
      chars = Math.max(chars, v === null || v === undefined ? 4 : Math.min(v.length, 60));
    }
    return Math.round(Math.min(420, Math.max(80, chars * 7.4 + 26)));
  });
}

/**
 * A read-only grid that draws only the rows in view, so ten thousand rows
 * scroll as smoothly as ten.
 */
export type Selection = { start: [number, number]; end: [number, number] };
export function ResultsGrid(props: {
  columns: Column[];
  rows: Row[];
  pinned?: number;
  widths?: number[];
  sort?: { col: number; direction: number };
  onSort?: (col: number) => void;
  onResize?: (col: number, width: number) => void;
  selection?: Selection;
  onSelect?: (range: Selection) => void;
  onInspect?: (value: string) => void;
  onCopy?: () => void;
}) {
  const { columns, rows } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(400);

  const measured = useMemo(() => measure(columns, rows), [columns, rows]);
  const widths = measured.map((w, i) => props.widths?.[i] ?? w);
  const cellStyle = (i: number): CSSProperties =>
    i < (props.pinned ?? 0)
      ? {
          width: widths[i],
          position: "sticky",
          left: NUM_W + widths.slice(0, i).reduce((s, w) => s + w, 0),
          zIndex: 1,
          background: "var(--surface-2)",
        }
      : { width: widths[i] };
  const { selection } = props;
  const selected = (i: number, j: number) =>
    selection &&
    [i, j].every(
      (n, k) =>
        n >= Math.min(selection.start[k], selection.end[k]) && n <= Math.max(selection.start[k], selection.end[k]),
    );
  const choose = (i: number, j: number, extend: boolean) =>
    props.onSelect?.({ start: extend && selection ? selection.start : [i, j], end: [i, j] });
  const total = NUM_W + widths.reduce((a, b) => a + b, 0);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = 0;
    el.scrollLeft = 0;
    setScrollTop(0);
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    setHeight(el.clientHeight);
    return () => ro.disconnect();
  }, [rows]);

  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + height) / ROW_H) + OVERSCAN);
  const visible: number[] = [];
  for (let i = first; i < last; i++) visible.push(i);

  return (
    <div
      className="grid-scroll"
      ref={scroller}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      onKeyDown={(e) => {
        if (!props.onSelect || !rows.length || !columns.length || e.target !== e.currentTarget) return;
        const [r, c] = selection?.end ?? [0, 0];
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
          e.preventDefault();
          props.onCopy?.();
        }
        if (e.key === "Enter") props.onInspect?.(rows[r]?.[c] ?? "NULL");
        if (!e.key.startsWith("Arrow")) return;
        e.preventDefault();
        const i = Math.min(
          rows.length - 1,
          Math.max(0, r + (e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0)),
        );
        const j = Math.min(
          columns.length - 1,
          Math.max(0, c + (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0)),
        );
        choose(i, j, e.shiftKey);
        const el = e.currentTarget;
        const top = i * ROW_H;
        if (top < el.scrollTop) el.scrollTop = top;
        if (top + HEAD_H + ROW_H > el.scrollTop + el.clientHeight)
          el.scrollTop = top + HEAD_H + ROW_H - el.clientHeight;
        if (j >= (props.pinned ?? 0)) el.scrollLeft = widths.slice(props.pinned ?? 0, j).reduce((s, w) => s + w, 0);
      }}
      role="table"
      aria-rowcount={rows.length + 1}
      aria-colcount={columns.length + 1}
      tabIndex={0}
    >
      <div style={{ width: total, height: HEAD_H + rows.length * ROW_H, position: "relative" }}>
        <div className="grid-head" role="row" style={{ height: HEAD_H, width: total }}>
          <div className="grid-cell num" style={{ width: NUM_W }} role="columnheader" aria-label="Row number" />
          {columns.map((c, i) => (
            <div
              key={i}
              className="grid-cell"
              style={cellStyle(i)}
              aria-sort={props.sort?.col === i ? (props.sort.direction === 1 ? "ascending" : "descending") : undefined}
              role="columnheader"
              title={`${c.name} (${c.type})`}
            >
              {props.onSort ? (
                <button className="col-name grid-sort" onClick={() => props.onSort?.(i)}>
                  {c.name}
                  {props.sort?.col === i && (props.sort.direction === 1 ? " ↑" : " ↓")}
                </button>
              ) : (
                <span className="col-name">{c.name}</span>
              )}
              {props.onResize && (
                <span
                  className="grid-resize"
                  role="separator"
                  aria-label={"Resize " + c.name}
                  aria-orientation="vertical"
                  tabIndex={0}
                  aria-valuenow={widths[i]}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowLeft" || e.key === "ArrowRight")
                      props.onResize?.(i, widths[i] + (e.key === "ArrowRight" ? 10 : -10));
                  }}
                  onPointerDown={(e) => {
                    const start = e.clientX,
                      original = widths[i],
                      el = e.currentTarget;
                    el.setPointerCapture(e.pointerId);
                    el.onpointermove = (ev) => props.onResize?.(i, original + ev.clientX - start);
                    el.onlostpointercapture = () => {
                      el.onpointermove = null;
                    };
                  }}
                />
              )}
              <span className="col-type">{c.type}</span>
            </div>
          ))}
        </div>
        {visible.map((i) => {
          const row = rows[i] ?? [];
          return (
            <div
              key={i}
              className="grid-row"
              role="row"
              aria-rowindex={i + 2}
              style={{ top: HEAD_H + i * ROW_H, height: ROW_H, width: total }}
            >
              <div className="grid-cell num" style={{ width: NUM_W }} role="cell">
                {i + 1}
              </div>
              {columns.map((_, j) => {
                const v = row[j];
                return (
                  <div
                    key={j}
                    className={v === null || v === undefined ? "grid-cell null" : "grid-cell"}
                    style={cellStyle(j)}
                    data-selected={!!selected(i, j)}
                    onMouseDown={(e) => {
                      if (!props.onSelect || e.button !== 0) return;
                      e.preventDefault();
                      scroller.current?.focus();
                      choose(i, j, e.shiftKey);
                    }}
                    onMouseEnter={(e) => {
                      if (e.buttons === 1 && selection) choose(i, j, true);
                    }}
                    onDoubleClick={() => props.onInspect?.(v ?? "NULL")}
                    role="cell"
                    title={v ?? "NULL"}
                  >
                    {v === null || v === undefined ? "NULL" : v === "" && props.onInspect ? '""' : v}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
