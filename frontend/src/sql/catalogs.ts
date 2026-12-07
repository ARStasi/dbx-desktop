// Pure helpers for the catalog browser.

import { qualified } from "./csv.ts";

/** The catalogs to offer, given every catalog and the saved selection. An empty selection means all. */
export function shownCatalogs(all: string[], visible: string[]): string[] {
  if (visible.length === 0) return all;
  const want = new Set(visible);
  return all.filter((c) => want.has(c));
}

/** The catalog to open: the saved one if it is still offered, else a sensible default. */
export function pickCurrent(shown: string[], saved: string): string {
  if (saved && shown.includes(saved)) return saved;
  if (shown.includes("main")) return "main";
  return shown.find((c) => c !== "system" && !c.startsWith("__")) ?? shown[0] ?? "";
}

/** Case-insensitive substring match. An empty query matches everything. */
export function matches(name: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === "" || name.toLowerCase().includes(q);
}

/** A pinned catalog, or a pinned schema when `schema` is set. */
export type Favorite = { catalog: string; schema?: string };

const lower = (s: string | undefined) => (s ?? "").toLowerCase();

/** Catalogs first, then their schemas, case-insensitively — the order the backend saves. */
export function sortFavorites(favs: Favorite[]): Favorite[] {
  return [...favs].sort(
    (a, b) => lower(a.catalog).localeCompare(lower(b.catalog)) || lower(a.schema).localeCompare(lower(b.schema)),
  );
}

export function isFavorite(favs: Favorite[], catalog: string, schema?: string): boolean {
  return favs.some((f) => f.catalog === catalog && (f.schema ?? "") === (schema ?? ""));
}

/** Pins the catalog or schema, or unpins it when it is already pinned. */
export function toggleFavorite(favs: Favorite[], catalog: string, schema?: string): Favorite[] {
  if (isFavorite(favs, catalog, schema)) {
    return favs.filter((f) => !(f.catalog === catalog && (f.schema ?? "") === (schema ?? "")));
  }
  return sortFavorites([...favs, schema ? { catalog, schema } : { catalog }]);
}

/** How a schema should present its tables and volumes so mixed schemas stay scannable. */
export type SchemaLayout = "grouped" | "tables" | "volumes" | "empty";

export function schemaLayout(opts: {
  includeVolumes: boolean;
  tableCount: number;
  volumeCount: number;
  tablesError?: boolean;
  volumesError?: boolean;
}): SchemaLayout {
  const hasTables = opts.tableCount > 0 || !!opts.tablesError;
  const hasVolumes = opts.includeVolumes && (opts.volumeCount > 0 || !!opts.volumesError);
  if (hasTables && hasVolumes) return "grouped";
  if (hasTables) return "tables";
  if (hasVolumes) return "volumes";
  return "empty";
}

/**
 * Returns the directory path to open in the Volumes view for a volume entry.
 * Volumes and folders open themselves; files open their containing folder.
 */
export function volumeOpenTarget(path: string, isDir: boolean): string {
  const clean = path.replace(/\/+$/, "");
  if (isDir) return clean;
  const parts = clean.split("/").filter(Boolean);
  // /Volumes/<catalog>/<schema>/<volume> has 4 segments; never trim above the volume root.
  if (parts.length <= 4) return clean;
  return "/" + parts.slice(0, -1).join("/");
}

/** Something picked in the catalog tree to insert into an editor. */
export type CatalogItem =
  | { kind: "catalog"; catalog: string }
  | { kind: "schema"; catalog: string; schema: string }
  | { kind: "table"; catalog: string; schema: string; table: string }
  | { kind: "column"; name: string }
  | { kind: "volume" | "folder" | "file"; path: string };

/** The language of the editor an item goes into. "text" gets the bare name, e.g. Markdown. */
export type SnippetLanguage = "sql" | "python" | "text";

/** Text to insert. A block is a whole statement and goes on lines of its own. */
export type Snippet = { text: string; block: boolean };

/** Rows a starter table query returns, so a first look stays quick on big tables. */
export const PREVIEW_LIMIT = 100;

type FileFormat = { sql: string; python: string };

/** How to read a data file by extension; other files are inserted as their path. */
function fileFormat(path: string): FileFormat | undefined {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1].toLowerCase();
  switch (ext) {
    case "csv":
      return {
        sql: "format => 'csv', header => true",
        python: 'spark.read.option("header", True).csv(PATH)',
      };
    case "tsv":
      return {
        sql: "format => 'csv', header => true, sep => '\\t'",
        python: 'spark.read.option("header", True).option("sep", "\\t").csv(PATH)',
      };
    case "json":
    case "jsonl":
    case "ndjson":
      return { sql: "format => 'json'", python: "spark.read.json(PATH)" };
    case "parquet":
      return { sql: "format => 'parquet'", python: "spark.read.parquet(PATH)" };
    case "orc":
      return { sql: "format => 'orc'", python: "spark.read.orc(PATH)" };
    case "avro":
      return { sql: "format => 'avro'", python: 'spark.read.format("avro").load(PATH)' };
    case "txt":
    case "log":
      return { sql: "format => 'text'", python: "spark.read.text(PATH)" };
    default:
      return undefined;
  }
}

/** A single-quoted SQL string literal. */
function sqlString(s: string): string {
  return "'" + s.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}

/** A double-quoted Python string literal. */
function pyString(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/**
 * What to insert for a catalog item: tables, volumes, folders and readable
 * files come as a starter query or command; catalogs, schemas, columns and
 * other files as their name or path.
 */
export function catalogSnippet(item: CatalogItem, lang: SnippetLanguage): Snippet {
  const word = (text: string): Snippet => ({ text, block: false });
  const block = (text: string): Snippet => ({ text, block: true });
  switch (item.kind) {
    case "catalog":
      return word(lang === "text" ? item.catalog : qualified(item.catalog));
    case "schema":
      return word(lang === "text" ? `${item.catalog}.${item.schema}` : qualified(item.catalog, item.schema));
    case "column":
      return word(lang === "text" ? item.name : qualified(item.name));
    case "table": {
      const name = qualified(item.catalog, item.schema, item.table);
      if (lang === "sql") return block(`SELECT * FROM ${name} LIMIT ${PREVIEW_LIMIT};`);
      if (lang === "python") return block(`df = spark.table(${pyString(name)})\ndisplay(df)`);
      return word([item.catalog, item.schema, item.table].join("."));
    }
    case "volume":
    case "folder":
      if (lang === "sql") return block(`LIST ${sqlString(item.path)};`);
      if (lang === "python") return block(`display(dbutils.fs.ls(${pyString(item.path)}))`);
      return word(item.path);
    case "file": {
      const f = fileFormat(item.path);
      if (!f || lang === "text") return word(item.path);
      if (lang === "sql") return block(`SELECT * FROM read_files(${sqlString(item.path)}, ${f.sql}) LIMIT ${PREVIEW_LIMIT};`);
      return block(`df = ${f.python.replace("PATH", () => pyString(item.path))}\ndisplay(df)`);
    }
  }
}

/**
 * Pads a block snippet with line breaks so it sits on lines of its own when
 * inserted between `before` and `after`, the text around the cursor.
 */
export function placeBlock(text: string, before: string, after: string): string {
  const lineBefore = before.slice(before.lastIndexOf("\n") + 1);
  const nl = after.indexOf("\n");
  const lineAfter = nl === -1 ? after : after.slice(0, nl);
  const lead = lineBefore.trim() === "" ? "" : "\n";
  const trail = lineAfter.trim() === "" ? "" : "\n";
  return lead + text + trail;
}
