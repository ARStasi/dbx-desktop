import { HEADER, parseNotebook } from "../notebook/format.ts";
import type { Table, Location } from "../../bindings/dbx-desktop/internal/discovery/models";

export type Fields = Record<string, string>;
export type Snapshot = {
  fields: Fields;
  unknown?: string[] | null;
  fetchedAt: number;
  source?: string;
  revision?: string;
  deployedAt?: number;
  error?: string;
};
export type Diff = {
  label: string;
  left?: string;
  right?: string;
  status: "unknown" | "ambiguous" | "equal" | "changed" | "source only" | "target only";
  risk?: string;
};

export function tableFields(table: Table): Fields {
  const fields: Fields = { "Object kind": table.kind };
  for (const [index, c] of (table.columns ?? []).entries()) {
    const key = "Column / " + c.name;
    if (fields[key]) throw Error("Ambiguous column names.");
    fields[key] = [c.type, c.nullable ? "nullable" : "required", "#" + (index + 1)].join(" · ");
  }
  return fields;
}

export function compareFields(a: Snapshot, b: Snapshot): Diff[] {
  if (a.error || b.error) return [{ label: "Incomplete metadata", status: "unknown", left: a.error, right: b.error }];
  if (a.source && b.source) return compareCells(a.source, b.source);
  const keys = new Set([...Object.keys(a.fields), ...Object.keys(b.fields)]);
  return [...keys].map((label) => {
    const left = a.fields[label],
      right = b.fields[label];
    const status =
      a.unknown?.includes(label) || b.unknown?.includes(label)
        ? "unknown"
        : left === undefined
          ? "target only"
          : right === undefined
            ? "source only"
            : left === right
              ? "equal"
              : "changed";
    let risk: string | undefined;
    if (label.startsWith("Column / ") && status === "source only") risk = "Column dropped in target";
    if (label.startsWith("Column / ") && status === "changed" && left.split(" · ")[0] !== right.split(" · ")[0])
      risk = "Review type compatibility";
    if (label.endsWith(" / dependencies") && status === "changed") risk = "Dependency changed";
    return { label, left, right, status, risk };
  });
}

// Align exact cells and unique titles first. Only pair unanchored edits
// one-to-one. An ambiguous block must use the normal Git file diff.
export function compareCells(before: string, after: string): Diff[] {
  if (!before.startsWith(HEADER) || !after.startsWith(HEADER)) return [];
  const a = parseNotebook(before),
    b = parseNotebook(after);
  const ambiguous: Diff[] = [{ label: "Cell correspondence unclear. Review the source files.", status: "ambiguous" }];
  if (a.length * b.length > 400000) return ambiguous;
  const format = (c: (typeof a)[number]) => [c.title, c.source].filter(Boolean).join("\n");
  const keys = (cells: typeof a) => cells.map((c) => (c.title ? "title:" + c.title : "body:" + c.source));
  const x = keys(a),
    y = keys(b);
  if (new Set(x).size !== x.length || new Set(y).size !== y.length) return ambiguous;
  const matches = x.map((key, i) => [i, y.indexOf(key)]).filter(([, j]) => j >= 0);
  const changes: Diff[] = [];
  let i = 0,
    j = 0;
  const emit = (ix?: number, iy?: number) => {
    const left = ix == null ? undefined : format(a[ix]),
      right = iy == null ? undefined : format(b[iy]);
    changes.push({
      label: "Cell " + (ix == null ? "—" : ix + 1) + " → " + (iy == null ? "—" : iy + 1),
      left,
      right,
      status: ix == null ? "target only" : iy == null ? "source only" : left === right ? "equal" : "changed",
    });
  };
  for (const [l, r] of [...matches, [x.length, y.length]]) {
    if (r < j || (l > i && r > j && (l - i !== 1 || r - j !== 1))) return ambiguous;
    if (l > i && r > j) emit(i++, j++);
    while (i < l) emit(i++);
    while (j < r) emit(undefined, j++);
    if (i < x.length && j < y.length) emit(i++, j++);
  }
  return changes;
}

export function aggregateSQL(l: Location, key: string) {
  const quote = (name: string) => "`" + name.replace(/`/g, "``") + "`";
  return (
    "SELECT COUNT(*) AS rows" +
    (key
      ? ", COUNT(DISTINCT " + quote(key) + ") AS distinct_keys, COUNT(*) - COUNT(" + quote(key) + ") AS null_keys"
      : "") +
    " FROM " +
    [l.catalog, l.schema, l.table].map(quote).join(".")
  );
}
export function redactedDiff(kind: string, rows: Diff[]) {
  return JSON.stringify({ kind, changes: rows.map(({ status, risk }, i) => ({ item: i + 1, status, risk })) }, null, 2);
}
