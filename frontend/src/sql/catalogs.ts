// Pure helpers for the catalog browser.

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

/** Badge count for a schema row: its tables plus its volumes, once either has loaded. */
export function schemaItemCount(opts: {
  includeVolumes: boolean;
  tablesReady: boolean;
  tableCount: number;
  volumesReady: boolean;
  volumeCount: number;
}): number | undefined {
  if (!opts.includeVolumes) {
    return opts.tablesReady ? opts.tableCount : undefined;
  }
  if (!opts.tablesReady && !opts.volumesReady) return undefined;
  return (opts.tablesReady ? opts.tableCount : 0) + (opts.volumesReady ? opts.volumeCount : 0);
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
