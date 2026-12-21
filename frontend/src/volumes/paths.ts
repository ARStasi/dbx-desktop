export interface ParsedVolumePath {
  path: string;
  catalog: string;
  schema: string;
  volume: string;
  volumeRoot: string;
  relSegments: string[];
  parent: string;
  name: string;
  isRoot: boolean;
}

export interface VolumeCrumb {
  label: string;
  path: string;
  isVolumeRoot: boolean;
}

export type FileIconKind =
  | "folder"
  | "fileTable"
  | "fileCode"
  | "fileJson"
  | "fileImage"
  | "fileArchive"
  | "fileText"
  | "file";

export interface FileKindInfo {
  icon: FileIconKind;
  label: string;
  queryable: boolean;
}

export type SortColumn = "name" | "kind" | "size" | "modified";
export type SortDir = "asc" | "desc";

/**
 * Normalizes a typed volume path or `catalog.schema.volume` shorthand.
 * Returns "" when the input is not a valid Unity Catalog volume path.
 */
export function normalizeVolumeInput(raw: string): string {
  let s = raw.trim().replace(/\\/g, "/");
  if (!s) return "";
  if (!s.startsWith("/") && !s.includes("/")) {
    const dotted = s.split(".");
    if (dotted.length === 3 && dotted.every(Boolean)) {
      s = `/Volumes/${dotted[0]}/${dotted[1]}/${dotted[2]}`;
    }
  }
  if (s.toLowerCase().startsWith("/volumes/")) {
    s = "/Volumes/" + s.slice("/volumes/".length);
  }
  if (!s.startsWith("/Volumes/")) return "";
  s = s.replace(/\/+/g, "/").replace(/\/$/, "");
  const parts = s.slice(1).split("/");
  if (parts.length < 4 || parts[0] !== "Volumes") return "";
  if (parts.some((p) => !p || p === "." || p === "..")) return "";
  return "/" + parts.join("/");
}

export function parseVolumePath(raw: string): ParsedVolumePath | null {
  const path = normalizeVolumeInput(raw);
  if (!path) return null;
  const parts = path.slice(1).split("/");
  const [, catalog, schema, volume, ...relSegments] = parts;
  const volumeRoot = `/Volumes/${catalog}/${schema}/${volume}`;
  const isRoot = relSegments.length === 0;
  const parent = isRoot ? "" : "/" + parts.slice(0, -1).join("/");
  return {
    path,
    catalog,
    schema,
    volume,
    volumeRoot,
    relSegments,
    parent,
    name: parts[parts.length - 1],
    isRoot,
  };
}

/** Splits a volume path into clickable breadcrumbs starting at the volume root. */
export function volumeCrumbs(raw: string): VolumeCrumb[] {
  const parsed = parseVolumePath(raw);
  if (!parsed) return [];
  const out: VolumeCrumb[] = [
    { label: parsed.volume, path: parsed.volumeRoot, isVolumeRoot: true },
  ];
  let acc = parsed.volumeRoot;
  for (const seg of parsed.relSegments) {
    acc = `${acc}/${seg}`;
    out.push({ label: seg, path: acc, isVolumeRoot: false });
  }
  return out;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`;
}

export function fileKindInfo(isDir: boolean, extRaw: string): FileKindInfo {
  if (isDir) return { icon: "folder", label: "Folder", queryable: false };
  const ext = extRaw.toLowerCase().replace(/^\./, "");
  switch (ext) {
    case "csv":
      return { icon: "fileTable", label: "CSV", queryable: true };
    case "tsv":
      return { icon: "fileTable", label: "TSV", queryable: true };
    case "parquet":
      return { icon: "fileTable", label: "Parquet", queryable: true };
    case "avro":
      return { icon: "fileTable", label: "Avro", queryable: true };
    case "orc":
      return { icon: "fileTable", label: "ORC", queryable: true };
    case "xlsx":
    case "xls":
      return { icon: "fileTable", label: "Excel", queryable: false };
    case "json":
    case "jsonl":
    case "ndjson":
      return { icon: "fileJson", label: ext.toUpperCase(), queryable: true };
    case "xml":
      return { icon: "fileCode", label: "XML", queryable: true };
    case "sql":
      return { icon: "fileCode", label: "SQL", queryable: false };
    case "py":
      return { icon: "fileCode", label: "Python", queryable: false };
    case "yaml":
    case "yml":
    case "toml":
    case "ini":
    case "sh":
    case "js":
    case "ts":
    case "go":
      return { icon: "fileCode", label: ext.toUpperCase(), queryable: false };
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "svg":
    case "bmp":
      return { icon: "fileImage", label: `${ext.toUpperCase()} image`, queryable: false };
    case "zip":
    case "gz":
    case "tar":
    case "tgz":
    case "7z":
    case "rar":
    case "whl":
      return { icon: "fileArchive", label: ext === "whl" ? "Wheel" : "Archive", queryable: false };
    case "md":
    case "markdown":
      return { icon: "fileText", label: "Markdown", queryable: false };
    case "txt":
    case "log":
      return { icon: "fileText", label: ext === "log" ? "Log" : "Text", queryable: true };
    case "pdf":
      return { icon: "fileText", label: "PDF", queryable: false };
    default:
      return { icon: "file", label: ext ? ext.toUpperCase() : "File", queryable: false };
  }
}

export interface SortableEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  modified: number;
  ext: string;
}

const kindCollator = new Intl.Collator(undefined, { sensitivity: "base" });
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Sorts entries with folders always grouped before files, like Finder/Explorer. */
export function sortEntries<T extends SortableEntry>(items: T[], by: SortColumn, dir: SortDir): T[] {
  const mult = dir === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let cmp = 0;
    if (by === "size") {
      cmp = a.size - b.size;
    } else if (by === "modified") {
      cmp = a.modified - b.modified;
    } else if (by === "kind") {
      cmp = kindCollator.compare(fileKindInfo(a.isDir, a.ext).label, fileKindInfo(b.isDir, b.ext).label);
    }
    if (cmp === 0) {
      cmp = nameCollator.compare(a.name, b.name);
    }
    return cmp * mult;
  });
}

export function bookmarkDisplay(raw: string): { title: string; subtitle: string } {
  const p = parseVolumePath(raw);
  if (!p) return { title: raw, subtitle: "" };
  const title = p.isRoot ? p.volume : `${p.volume} / ${p.relSegments.join("/")}`;
  return { title, subtitle: `${p.catalog}.${p.schema}` };
}

export function databricksVolumeUrl(host: string, rawPath: string): string {
  const p = parseVolumePath(rawPath);
  if (!p || !host) return "";
  const base = host.replace(/\/$/, "");
  return `${base}/explore/data/volumes/${encodeURIComponent(p.catalog)}/${encodeURIComponent(p.schema)}/${encodeURIComponent(p.volume)}`;
}

/** Name-stem selection end for rename dialogs (preselects filename without extension). */
export function renameSelectEnd(name: string, isDir: boolean): number {
  if (isDir) return name.length;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? dot : name.length;
}
