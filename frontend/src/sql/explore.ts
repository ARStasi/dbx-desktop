export type Cell = string | null;
export type Row = Cell[] | null;
export interface Field {
  name: string;
  type: string;
}
export type Filter = { op: "contains" | "equals" | "null" | "empty" | "not null" | ">" | "<"; value: string };
export interface Visual {
  kind: "bar" | "line" | "scatter";
  x: number;
  y: number;
  group: number;
  aggregate: "count" | "sum" | "avg" | "none";
  title: string;
  xLabel: string;
  yLabel: string;
}
export interface Layout {
  schema: string;
  view: "Grid" | "Chart" | "Pivot";
  visual: Visual;
  hidden: number[];
  pinned: number[];
  widths: Record<number, number>;
  filters: Record<number, Filter>;
  search: string;
  sort?: { col: number; direction: 1 | -1 };
}
export const numeric = (field?: Field) =>
  /^(?:tinyint|smallint|int|integer|bigint|long|short|byte|float|double|real|decimal|numeric)\b/i.test(
    field?.type ?? "",
  );
export const schemaKey = (cols: Field[]) => JSON.stringify(cols.map((c) => [c.name, c.type]));
export function initialLayout(cols: Field[]): Layout {
  const y = cols.findIndex(numeric);
  const x = Math.max(
    0,
    cols.findIndex((_, i) => i !== y),
  );
  return {
    schema: schemaKey(cols),
    view: "Grid",
    hidden: [],
    pinned: [],
    widths: {},
    filters: {},
    search: "",
    visual: { kind: "bar", x, y, group: -1, aggregate: y < 0 ? "count" : "sum", title: "", xLabel: "", yLabel: "" },
  };
}

export function compare(a: Cell, b: Cell, field: Field): number {
  if (a === b) return 0;
  if (a === null || b === null) return a === null ? 1 : -1;
  if (a === "" || b === "") return a === "" ? -1 : 1;
  if (numeric(field)) {
    const diff = Number(a) - Number(b);
    if (diff) return diff;
    if (/^-?\d+$/.test(a) && /^-?\d+$/.test(b)) {
      const x = BigInt(a),
        y = BigInt(b);
      return x === y ? 0 : x < y ? -1 : 1;
    }
    if (!Number.isNaN(diff)) return 0;
  } else if (/^(date|timestamp)/i.test(field.type)) {
    const diff = Date.parse(a) - Date.parse(b);
    if (!Number.isNaN(diff)) return diff;
  }
  return a.localeCompare(b);
}

export function visibleRows(cols: Field[], rows: Row[], layout: Layout) {
  const term = layout.search.toLowerCase();
  const filters = Object.entries(layout.filters);
  const selected = rows.filter(
    (row) =>
      (!term || row?.some((v) => v?.toLowerCase().includes(term))) &&
      filters.every(([key, { op, value }]) => {
        const i = Number(key),
          v = row?.[i] ?? null;
        switch (op) {
          case "null":
            return v === null;
          case "not null":
            return v !== null;
          case "empty":
            return v === "";
          case "equals":
            return v === value;
          case "contains":
            return v?.toLowerCase().includes(value.toLowerCase());
          case ">":
          case "<":
            return v != null && compare(v, value, cols[i]) * (op === ">" ? 1 : -1) > 0;
        }
      }),
  );
  const sort = layout.sort;
  if (sort)
    selected.sort((a, b) => sort.direction * compare(a?.[sort.col] ?? null, b?.[sort.col] ?? null, cols[sort.col]));
  return selected;
}

export function fieldLabel(cols: Field[], i: number) {
  const name = cols[i]?.name ?? "";
  return cols.some((c, j) => j !== i && c.name === name) ? name + " (#" + (i + 1) + ")" : name;
}

export function project(rows: Row[], ids: number[]) {
  return rows.map((row) => ids.map((i) => row?.[i] ?? null));
}

export interface Point {
  x: Cell;
  group: Cell;
  y: number | null;
}
export const displayCell = (v: Cell) => (v === null ? "NULL" : v === "" ? '""' : v);

export function summarize(cols: Field[], rows: Row[], v: Visual, pivot = false): { points: Point[]; error?: string } {
  const invalid = (error: string) => ({ points: [], error });
  if (!cols[v.x] || (v.group >= 0 && !cols[v.group])) return invalid("Choose fields from this result.");
  if (pivot && (v.group < 0 || v.aggregate === "none"))
    return invalid("Choose a column field and an aggregation for the pivot.");
  if (v.aggregate !== "count" && !numeric(cols[v.y])) return invalid("Choose a numeric measure or count rows.");
  if (!pivot && v.kind === "scatter" && !numeric(cols[v.x])) return invalid("Scatter plots need a numeric X field.");
  const groups = new Set<Cell>(),
    categories = new Set<Cell>();
  const buckets = new Map<string, { x: Cell; group: Cell; sum: number; n: number }>();
  const points: Point[] = [];
  const unaggregated = new Set<string>();
  for (const row of rows) {
    const x = row?.[v.x] ?? null,
      group = v.group < 0 ? "" : (row?.[v.group] ?? null);
    groups.add(group);
    categories.add(x);
    if (groups.size > (pivot ? 100 : 12) || categories.size > (pivot ? 1000 : v.kind === "scatter" ? 10000 : 100))
      return invalid("Too many categories. Filter rows or choose a field with fewer distinct values.");
    const raw = row?.[v.y];
    const n = raw == null || raw === "" || !Number.isFinite(Number(raw)) ? null : Number(raw);
    if (v.aggregate === "none") {
      if (v.kind !== "scatter") {
        const key = JSON.stringify([x, group]);
        if (unaggregated.has(key))
          return invalid("Repeated X values in a series. Choose an aggregation or a scatter plot.");
        unaggregated.add(key);
      }
      points.push({ x, group, y: n });
      continue;
    }
    const key = JSON.stringify([x, group]);
    const b = buckets.get(key) ?? { x, group, sum: 0, n: 0 };
    if (v.aggregate === "count" || n !== null) {
      b.n++;
      b.sum += n ?? 0;
    }
    buckets.set(key, b);
  }
  for (const { x, group, sum, n } of buckets.values())
    points.push({ x, group, y: v.aggregate === "count" ? n : !n ? null : v.aggregate === "avg" ? sum / n : sum });
  if (!pivot && v.kind !== "scatter" && points.length > 1200)
    return invalid("Too many points. Choose an aggregation or narrow the result.");
  return { points };
}

export function pivotTable(points: Point[]) {
  const fields = Array.from(new Set(points.map((p) => p.group)));
  const values = new Map<Cell, Map<Cell, number | null>>();
  for (const p of points) {
    if (!values.has(p.x)) values.set(p.x, new Map());
    values.get(p.x)!.set(p.group, p.y);
  }
  return { fields, rows: Array.from(values, ([x, m]) => ({ x, cells: fields.map((f) => m.get(f) ?? null) })) };
}

// Only wrap a simple single SELECT.
// SQL limits are left for manual editing. Local filters never become SQL.
export function aggregationDraft(sql: string, cols: Field[], v: Visual) {
  const query = sql.trim().replace(/;$/, "");
  const dims = [...new Set([v.x, v.group].filter((i) => i >= 0))];
  const used = v.aggregate === "count" ? dims : [...dims, v.y];
  if (
    !/^select\b/i.test(query) ||
    /;|--|\/\*|\b(limit|offset|fetch)\b/i.test(query) ||
    !dims.length ||
    v.aggregate === "none" ||
    used.some(
      (i) => !cols[i] || cols.filter((c) => c.name.toLowerCase() === cols[i].name.toLowerCase()).length !== 1,
    ) ||
    (v.aggregate !== "count" && !numeric(cols[v.y]))
  )
    return "";
  const quote = (i: number) => "`" + cols[i].name.replace(/`/g, "``") + "`";
  const group = dims.map(quote).join(", ");
  const metric = v.aggregate === "count" ? "COUNT(*)" : v.aggregate.toUpperCase() + "(" + quote(v.y) + ")";
  return "SELECT " + group + ", " + metric + " AS metric\nFROM (\n" + query + "\n) AS source_rows\nGROUP BY " + group;
}
