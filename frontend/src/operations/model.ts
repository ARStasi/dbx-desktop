import { isoDay, type Rec } from "../insights/model.ts";

export const DAY = 86_400_000;
export function period(days: number, now = Date.now()) {
  const end = Math.floor(now / DAY) * DAY;
  return { from: isoDay(end - days * DAY), until: isoDay(end) };
}
export type Alias = {
  profile: string;
  user: string;
  workspaceId: string;
  group: string;
  tags: string[];
  host?: string;
  cloud?: string;
  region?: string;
  canOpen: boolean;
};

export function groupAliases(aliases: Alias[], reportOnly: string[]) {
  const out = new Map<string, Alias[]>();
  for (const alias of aliases) {
    if (!alias.workspaceId || !alias.user) continue;
    const entries = out.get(alias.workspaceId) ?? [];
    entries.push(alias);
    out.set(alias.workspaceId, entries);
  }
  for (const id of reportOnly) if (!out.has(id)) out.set(id, []);
  return out;
}

export function selectedIDs(groups: Map<string, Alias[]>, key: string) {
  return Array.from(groups)
    .filter(([, aliases]) => aliases.some((a) => key === "group:" + a.group || a.tags.some((t) => key === "tag:" + t)))
    .map(([id]) => id);
}

export const sources = {
  usage: "system.billing.usage",
  jobs: "system.lakeflow.job_run_timeline",
  queries: "system.query.history",
};
export type Metric = keyof typeof sources;
export const metrics = Object.keys(sources) as Metric[];

export type Reports = Partial<Record<Metric, Rec[]>>;
export type Rank = "failures" | "rate" | "dbus" | "p95" | "latest";
function number(input?: string | null) {
  return input && Number.isFinite(Number(input)) ? Number(input) : undefined;
}

export function healthRow(id: string | null, reports: Reports) {
  const find = (metric: Metric) => reports[metric]?.find((r) => r.workspace_id === id);
  const q = find("queries");
  const job = find("jobs");
  const usage = find("usage");
  const queries = number(q?.total);
  const errors = number(q?.failed);
  return {
    id,
    dbus: number(usage?.dbus),
    failures: number(job?.failed),
    runs: number(job?.total),
    jobId: job?.job_id,
    runId: job?.run_id,
    errors,
    queries,
    rate: queries && errors !== undefined ? errors / queries : undefined,
    p95: number(q?.p95),
    latest: Math.max(...[q, job, usage].map((r) => number(r?.latest) ?? 0)),
  };
}

export function ranked(ids: string[], reports: Reports, rank: Rank) {
  const rows = [...new Set(ids)].map((id) => ({ ...healthRow(id, reports), id }));
  return rows.sort(
    (a, b) =>
      (b[rank] ?? -Infinity) - (a[rank] ?? -Infinity) ||
      (b.rate ?? -Infinity) - (a.rate ?? -Infinity) ||
      a.id.localeCompare(b.id),
  );
}

export function coverage(ids: string[], rows: Rec[]) {
  const missing = ids.filter((id) => !rows.some((r) => r.workspace_id === id));
  const latest = Math.max(0, ...rows.map((r) => number(r.latest) ?? 0));
  return { missing, latest, count: ids.length - missing.length };
}

export function reportSummary(
  ids: string[],
  sections: Partial<Record<Metric, { rows?: Rec[]; at?: number; truncated?: boolean }>>,
) {
  const at = Math.max(0, ...metrics.map((k) => sections[k]?.at ?? 0));
  if (!at || !ids.length) return null;
  const available = (k: Metric, id: string) =>
    !sections[k]?.truncated && sections[k]?.rows?.some((row) => row.workspace_id === id);
  const covered = ids.filter((id) => metrics.every((k) => available(k, id))).length;
  const failed = ids.every((id) => available("jobs", id))
    ? (healthRow(null, { jobs: sections.jobs?.rows }).failures ?? null)
    : null;
  return { selected: ids.length, covered, failed, at };
}
