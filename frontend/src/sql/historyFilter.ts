import type { HistoryEntry } from "../../bindings/dbx-desktop/internal/queries/models";

export type HistoryStatusFilter = "all" | "succeeded" | "failed";

export interface HistoryFilterOptions {
  query: string;
  status: HistoryStatusFilter;
  onlyFilePath?: string;
}

/** Filters execution history entries by search text, status, and optional source file. */
export function filterHistory(entries: HistoryEntry[], opts: HistoryFilterOptions): HistoryEntry[] {
  const q = opts.query.trim().toLowerCase();
  const fileTarget = opts.onlyFilePath?.trim() ?? "";
  return entries.filter((e) => {
    if (fileTarget && e.filePath !== fileTarget) return false;
    if (opts.status === "succeeded" && e.status !== "SUCCEEDED") return false;
    if (opts.status === "failed" && e.status !== "FAILED") return false;
    if (!q) return true;
    return (
      e.statement.toLowerCase().includes(q) ||
      (e.error ?? "").toLowerCase().includes(q) ||
      (e.fileName ?? "").toLowerCase().includes(q) ||
      (e.computeName ?? "").toLowerCase().includes(q) ||
      (e.outputPreview ?? "").toLowerCase().includes(q)
    );
  });
}

/** Formats duration in milliseconds into a concise label. */
export function formatDuration(ms: number): string {
  if (!ms || ms < 0) return "";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}
