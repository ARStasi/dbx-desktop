// Pure helpers for the Insights view: turning statement results into rows,
// stacking daily usage for the chart, and formatting values.

export type Cell = string | null;
export type Result = { columns?: { name: string }[] | null; rows?: (Cell[] | null)[] | null };
export type Rec = Record<string, Cell>;

/** Rows keyed by column name. */
export function records(r: Result | null | undefined): Rec[] {
  const cols = (r?.columns ?? []).map((c) => c.name);
  return (r?.rows ?? []).map((row) => {
    const out: Rec = {};
    cols.forEach((c, i) => (out[c] = row?.[i] ?? null));
    return out;
  });
}

export function num(v: Cell | undefined): number {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export type Stack = {
  days: string[];
  /** Series in fixed order: largest first, "Other" last. */
  series: string[];
  /** values[dayIndex][seriesIndex] */
  values: number[][];
  totals: number[];
  grand: number;
};

/**
 * Stacks daily rows by product. The largest `top` products keep their own
 * series; the rest fold into "Other", so colors never run out or repeat.
 * Days with no usage are filled in so gaps read as zero, not as missing.
 */
export function stackDaily(rows: Rec[], measure: string, from: string, to: string, top = 5): Stack {
  const byProduct = new Map<string, number>();
  for (const r of rows) {
    const p = r.product || "Unknown";
    byProduct.set(p, (byProduct.get(p) ?? 0) + num(r[measure]));
  }
  const ranked = [...byProduct.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([p]) => p);
  const keep = ranked.length > top + 1 ? ranked.slice(0, top) : ranked;
  const series = ranked.length > keep.length ? [...keep, "Other"] : keep;
  const idx = new Map(series.map((s, i) => [s, i]));

  const days = dayRange(from, to);
  const dayIdx = new Map(days.map((d, i) => [d, i]));
  const values = days.map(() => series.map(() => 0));
  for (const r of rows) {
    const d = dayIdx.get((r.usage_date ?? "").slice(0, 10));
    if (d === undefined) continue;
    const s = idx.get(r.product || "Unknown") ?? idx.get("Other");
    if (s === undefined) continue;
    values[d][s] += num(r[measure]);
  }
  const totals = values.map((v) => v.reduce((a, b) => a + b, 0));
  return { days, series, values, totals, grand: totals.reduce((a, b) => a + b, 0) };
}

/** Every ISO date from `from` to `to`, inclusive. */
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  const d = new Date(from + "T00:00:00Z");
  const end = new Date(to + "T00:00:00Z");
  while (d <= end && out.length < 400) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** "Model serving" from "MODEL_SERVING". */
export function productLabel(p: string): string {
  if (p === "Other" || /[a-z]/.test(p)) return p;
  const map: Record<string, string> = { SQL: "SQL", DLT: "Pipelines (DLT)", ALL_PURPOSE: "All-purpose compute", AI_GATEWAY: "AI Gateway" };
  if (map[p]) return map[p];
  const s = p.toLowerCase().replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function fmtNumber(n: number, digits = 0): string {
  return n.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

export function fmtCompact(n: number): string {
  return n.toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 });
}

export function fmtUSD(n: number): string {
  return n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: n >= 100 ? 0 : 2 });
}

export function fmtBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}

export function fmtSeconds(s: number): string {
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = s / 60;
  if (m < 60) return `${m.toFixed(1)} min`;
  return `${(m / 60).toFixed(1)} hr`;
}

/** A timestamp from a result, shown in local time. */
export function fmtTime(v: Cell): string {
  if (!v) return "";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** A short one-line preview of a SQL statement. */
export function sqlPreview(v: Cell, max = 140): string {
  const s = (v ?? "").replace(/--[^\n]*/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** A tidy axis maximum and tick step for values up to `max`. */
export function niceScale(max: number, ticks = 4): { max: number; step: number } {
  if (max <= 0) return { max: 1, step: 0.25 };
  const raw = max / ticks;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  return { max: Math.ceil(max / step) * step, step };
}
