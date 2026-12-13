import type { Visual } from "../sql/explore.ts";

export type Section = {
  id: string;
  name: string;
  kind: "query" | "markdown" | "chart" | "pivot";
  text: string;
  source: string;
  visual?: Visual;
  schema?: string;
};
export type Parameter = { name: string; kind: "choice" | "number" | "text" | "date"; choices: string[] };
export type Book = { version: 1; title: string; source: string; sections: Section[]; parameters: Parameter[] };
export function section(kind: Section["kind"], source = "", text = ""): Section {
  return { kind, id: crypto.randomUUID(), name: kind[0].toUpperCase() + kind.slice(1), source, text };
}
export function blankBook(sql = ""): Book {
  return {
    version: 1,
    title: "New analysis",
    source: "Reporting",
    parameters: [],
    sections: [section("query", "", sql)],
  };
}

// Read and save through the same allowlist. Runtime bindings, UI filters,
// parameter history, timestamps, and results never enter the definition.
export function definition(input: unknown): Book {
  const obj = input as Book;
  const string = (s: unknown) => {
    if (typeof s !== "string") throw Error("Invalid workbook text.");
    return s;
  };
  if (obj?.version !== 1 || !Array.isArray(obj.sections) || !Array.isArray(obj.parameters))
    throw Error("Invalid workbook definition.");
  const ids = new Set<string>();
  const sections = obj.sections.map((s): Section => {
    if (
      !["query", "markdown", "chart", "pivot"].includes(s.kind) ||
      !/^[-a-zA-Z0-9]{1,100}$/.test(s.id) ||
      Object.prototype.hasOwnProperty.call(Object.prototype, s.id) ||
      ids.has(s.id)
    )
      throw Error("Invalid section or duplicate ID.");
    ids.add(s.id);
    const base: Section = {
      kind: s.kind,
      id: string(s.id),
      name: string(s.name),
      text: string(s.text),
      source: string(s.source),
    };
    const v = s.visual;
    if (v && (s.kind === "chart" || s.kind === "pivot")) {
      if (
        !["bar", "line", "scatter"].includes(v.kind) ||
        !["sum", "avg", "none", "count"].includes(v.aggregate) ||
        ![v.x, v.y, v.group].every((n) => Number.isInteger(n) && n >= -1 && n < 16384)
      )
        throw Error("Invalid visual.");
      base.visual = {
        kind: v.kind,
        aggregate: v.aggregate,
        x: v.x,
        y: v.y,
        group: v.group,
        title: string(v.title),
        xLabel: string(v.xLabel),
        yLabel: string(v.yLabel),
      };
      base.schema = string(s.schema);
    }
    return base;
  });
  const parameters = obj.parameters.map((p) => {
    if (!["choice", "number", "text", "date"].includes(p.kind) || !Array.isArray(p.choices))
      throw Error("Invalid parameter.");
    return { name: string(p.name), kind: p.kind, choices: p.kind === "choice" ? p.choices.map(string) : [] };
  });
  return { version: 1, title: string(obj.title), source: string(obj.source), sections, parameters };
}
export function queryGroups(book: Book, ids: string[], values: Record<string, string>, binding: string) {
  const groups = new Map<string, Section[]>();
  for (const q of book.sections.filter((s) => s.kind === "query" && ids.includes(s.id))) {
    const key = queryKey(book, q, values, binding);
    groups.set(key, [...(groups.get(key) ?? []), q]);
  }
  return groups;
}
export function queryKey(book: Book, q: Section, values: Record<string, string>, binding: string) {
  return JSON.stringify([
    book.source,
    binding,
    q.text,
    book.parameters.map((p) => [p, Object.prototype.hasOwnProperty.call(values, p.name) ? values[p.name] : ""]),
  ]);
}

export function change(prior: number, current: number) {
  return prior === 0 ? undefined : ((current - prior) / Math.abs(prior)) * 100;
}
