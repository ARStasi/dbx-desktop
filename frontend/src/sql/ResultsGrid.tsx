import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Column } from "../../bindings/dbx-desktop/internal/sqlexec/models";

type Row = (string | null)[] | null;

const ROW_H = 26;
const HEAD_H = 30;
const NUM_W = 56;
const OVERSCAN_ROWS = 12;
const OVERSCAN_COLS = 3;
const H_VIRT_THRESHOLD = 20;

/** Column widths from the header and a sample of rows, in pixels. */
function measure(columns: Column[], rows: Row[]): number[] {
  const sampleLen = Math.min(rows.length, 200);
  return columns.map((c, i) => {
    // The header shows the name and the type side by side.
    let chars = c.name.length + c.type.length * 0.8 + 1;
    for (let r = 0; r < sampleLen; r++) {
      const v = rows[r]?.[i];
      chars = Math.max(chars, v === null || v === undefined ? 4 : Math.min(v.length, 60));
    }
    return Math.round(Math.min(420, Math.max(80, chars * 7.4 + 26)));
  });
}

function findColAtOffset(offsets: number[], startIdx: number, target: number): number {
  let lo = startIdx;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * A read-only grid that draws only the rows (and columns on wide results) in
 * view, so ten thousand rows scroll as smoothly as ten.
 */
export type Selection = { start: [number, number]; end: [number, number] };
export const ResultsGrid = memo(function ResultsGrid(props: {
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
  const { columns, rows, selection } = props;
  const pinnedCount = Math.min(props.pinned ?? 0, columns.length);
  const scroller = useRef<HTMLDivElement>(null);
  const rafRef = useRef(0);
  const [viewport, setViewport] = useState({ firstRow: 0, scrollLeft: 0, height: 400, width: 1000 });
  const [dragWidth, setDragWidth] = useState<{ col: number; width: number } | null>(null);

  const measured = useMemo(() => measure(columns, rows), [columns, rows]);
  const widths = useMemo(
    () =>
      measured.map((w, i) => {
        if (dragWidth && dragWidth.col === i) return dragWidth.width;
        return props.widths?.[i] ?? w;
      }),
    [measured, props.widths, dragWidth],
  );

  // Prefix sums for O(1) sticky offsets, total width, and horizontal windowing.
  const { offsets, cellStyles, total, pinnedWidth } = useMemo(() => {
    const offs = new Array<number>(widths.length + 1);
    offs[0] = NUM_W;
    for (let i = 0; i < widths.length; i++) {
      offs[i + 1] = offs[i] + widths[i];
    }
    const styles: CSSProperties[] = new Array(widths.length);
    for (let i = 0; i < widths.length; i++) {
      styles[i] =
        i < pinnedCount
          ? {
              width: widths[i],
              position: "sticky",
              left: offs[i],
              zIndex: 1,
              background: "var(--surface-2)",
            }
          : { width: widths[i] };
    }
    return {
      offsets: offs,
      cellStyles: styles,
      total: offs[widths.length],
      pinnedWidth: offs[pinnedCount] - NUM_W,
    };
  }, [widths, pinnedCount]);

  // Precompute selection rectangle bounds once per render instead of per cell.
  const selBounds = useMemo(() => {
    if (!selection) return null;
    return {
      minR: Math.min(selection.start[0], selection.end[0]),
      maxR: Math.max(selection.start[0], selection.end[0]),
      minC: Math.min(selection.start[1], selection.end[1]),
      maxC: Math.max(selection.start[1], selection.end[1]),
    };
  }, [selection]);

  const choose = useCallback(
    (i: number, j: number, extend: boolean) =>
      props.onSelect?.({ start: extend && selection ? selection.start : [i, j], end: [i, j] }),
    [props.onSelect, selection],
  );

  // Observe container dimensions once (never torn down when rows change).
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const syncSize = () => {
      const h = el.clientHeight || 400;
      const w = el.clientWidth || 1000;
      setViewport((cur) => (cur.height === h && cur.width === w ? cur : { ...cur, height: h, width: w }));
    };
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    syncSize();
    return () => {
      ro.disconnect();
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  // Reset scroll position when dataset changes.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = 0;
    el.scrollLeft = 0;
    setViewport((cur) => (cur.firstRow === 0 && cur.scrollLeft === 0 ? cur : { ...cur, firstRow: 0, scrollLeft: 0 }));
  }, [rows]);

  const useHorizVirt = columns.length > H_VIRT_THRESHOLD && columns.length > pinnedCount;

  const handleScroll = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const el = scroller.current;
      if (!el) return;
      const nextFirstRow = Math.floor(el.scrollTop / ROW_H);
      // Quantize scrollLeft to 64px buckets when horizontal virtualization is active;
      // otherwise ignore scrollLeft so horizontal scrolling never triggers React renders.
      const nextScrollLeft = useHorizVirt ? Math.floor(el.scrollLeft / 64) * 64 : 0;
      setViewport((cur) =>
        cur.firstRow === nextFirstRow && cur.scrollLeft === nextScrollLeft
          ? cur
          : { ...cur, firstRow: nextFirstRow, scrollLeft: nextScrollLeft },
      );
    });
  }, [useHorizVirt]);

  const first = Math.max(0, viewport.firstRow - OVERSCAN_ROWS);
  const last = Math.min(rows.length, viewport.firstRow + Math.ceil(viewport.height / ROW_H) + OVERSCAN_ROWS);

  // Compute rendered unpinned column range + leading spacer width.
  let unpinnedStart = pinnedCount;
  let unpinnedEnd = columns.length;
  let leftSpacerW = 0;
  if (useHorizVirt) {
    const viewStart = NUM_W + pinnedWidth + viewport.scrollLeft;
    const viewEnd = viewStart + Math.max(viewport.width, 400);
    unpinnedStart = Math.max(pinnedCount, findColAtOffset(offsets, pinnedCount, viewStart) - OVERSCAN_COLS);
    unpinnedEnd = Math.min(columns.length, findColAtOffset(offsets, pinnedCount, viewEnd) + OVERSCAN_COLS + 1);
    leftSpacerW = offsets[unpinnedStart] - offsets[pinnedCount];
  }

  const visibleCols = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < pinnedCount; i++) out.push(i);
    for (let i = unpinnedStart; i < unpinnedEnd; i++) out.push(i);
    return out;
  }, [pinnedCount, unpinnedStart, unpinnedEnd]);

  const visibleRowsIdx: number[] = [];
  for (let i = first; i < last; i++) visibleRowsIdx.push(i);

  return (
    <div
      className="grid-scroll"
      ref={scroller}
      onScroll={handleScroll}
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
        if (j >= pinnedCount) el.scrollLeft = offsets[j] - offsets[pinnedCount];
      }}
      role="table"
      aria-rowcount={rows.length + 1}
      aria-colcount={columns.length + 1}
      tabIndex={0}
    >
      <div style={{ width: total, height: HEAD_H + rows.length * ROW_H, position: "relative" }}>
        <div className="grid-head" role="row" style={{ height: HEAD_H, width: total }}>
          <div className="grid-cell num" style={{ width: NUM_W }} role="columnheader" aria-label="Row number" />
          {visibleCols.map((i, idx) => {
            const c = columns[i];
            const needsSpacer = idx === pinnedCount && leftSpacerW > 0;
            return (
              <div
                key={i}
                className="grid-cell"
                style={needsSpacer ? { ...cellStyles[i], marginLeft: leftSpacerW } : cellStyles[i]}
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
                      const start = e.clientX;
                      const original = widths[i];
                      const el = e.currentTarget;
                      let latest = original;
                      let dragRaf = 0;
                      el.setPointerCapture(e.pointerId);
                      el.onpointermove = (ev) => {
                        latest = Math.max(64, Math.min(1200, Math.round(original + ev.clientX - start)));
                        if (!dragRaf) {
                          dragRaf = requestAnimationFrame(() => {
                            dragRaf = 0;
                            setDragWidth({ col: i, width: latest });
                          });
                        }
                      };
                      el.onlostpointercapture = () => {
                        if (dragRaf) cancelAnimationFrame(dragRaf);
                        el.onpointermove = null;
                        el.onlostpointercapture = null;
                        setDragWidth(null);
                        if (latest !== original) props.onResize?.(i, latest);
                      };
                    }}
                  />
                )}
                <span className="col-type">{c.type}</span>
              </div>
            );
          })}
        </div>
        {visibleRowsIdx.map((i) => {
          const row = rows[i] ?? [];
          const rowInSel = selBounds !== null && i >= selBounds.minR && i <= selBounds.maxR;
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
              {visibleCols.map((j, idx) => {
                const v = row[j];
                const isSel = rowInSel && j >= selBounds!.minC && j <= selBounds!.maxC;
                const needsSpacer = idx === pinnedCount && leftSpacerW > 0;
                return (
                  <div
                    key={j}
                    className={v === null || v === undefined ? "grid-cell null" : "grid-cell"}
                    style={needsSpacer ? { ...cellStyles[j], marginLeft: leftSpacerW } : cellStyles[j]}
                    data-selected={isSel}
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
});
