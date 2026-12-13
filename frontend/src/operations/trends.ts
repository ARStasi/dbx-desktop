import { isoDay, num, type Rec } from "../insights/model.ts";
import { DAY } from "./model.ts";

export function budgetWindow(now = Date.now()) {
  const until = Math.floor(now / DAY) * DAY;
  const d = new Date(until);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return {
    from: isoDay(start - 28 * DAY),
    until: isoDay(until),
    start: isoDay(start),
    days: (until - start) / DAY,
    monthDays: (end - start) / DAY,
  };
}

export function median(samples: number[]) {
  if (!samples.length) return undefined;
  const a = [...samples].sort((a, b) => a - b);
  return (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2;
}

export function unusual(current: number, prior: number[], pct: number, floor: number) {
  if (prior.length !== 4) return;
  const baseline = median(prior)!;
  if (current - baseline > floor && current > baseline * (1 + pct / 100))
    return { baseline, excess: current - baseline };
}

export type Budget = {
  metric: "dbus" | "usd";
  threshold: number;
  tag: string;
  product: string;
  allocation: string;
  percent: number;
  floor: number;
};
export function budget(rows: Rec[], ids: string[], until: string, params: Budget, truncated: boolean) {
  const window = budgetWindow(Date.parse(until));
  const { metric, percent, floor } = params;
  const allDays = new Map<string, Set<string>>();
  const daily = new Map<string, number>();
  const byAllocation = new Map<string | null, number>();
  const resources = new Map<
    string,
    { workspace: string; resource: string; product: string; job: string | null; days: Map<string, number> }
  >();
  const missing = new Set<string>();
  let actual = 0,
    dbus = 0,
    unpriced = 0;
  for (const r of rows) {
    const day = r.usage_date;
    if (!day || day < window.from || day >= window.until || !r.workspace_id || !ids.includes(r.workspace_id)) continue;
    const seen = allDays.get(day) ?? new Set<string>();
    seen.add(r.workspace_id);
    allDays.set(day, seen);
    if (params.product && params.product !== r.product) continue;
    const value = num(r[metric]);
    if (day >= window.start) byAllocation.set(r.allocation, (byAllocation.get(r.allocation) ?? 0) + value);
    if (params.allocation && JSON.stringify(r.allocation) !== params.allocation) continue;
    if ((metric === "usd" && num(r.unpriced) > 0) || r[metric] == null || !Number.isFinite(Number(r[metric])))
      missing.add(day);
    if (day >= window.start) {
      dbus += num(r.dbus);
      actual += value;
      unpriced += num(r.unpriced);
    }
    daily.set(day, (daily.get(day) ?? 0) + value);
    const key = JSON.stringify([r.workspace_id, r.product, r.resource, r.job_id]);
    const item = resources.get(key) ?? {
      workspace: r.workspace_id!,
      resource: r.resource!,
      product: r.product!,
      job: r.job_id,
      days: new Map<string, number>(),
    };
    item.days.set(day, (item.days.get(day) ?? 0) + value);
    resources.set(key, item);
  }
  const covered = (day: string) => !truncated && !missing.has(day) && ids.every((id) => allDays.get(day)?.has(id));
  const alerts: {
    day: string;
    current: number;
    baseline: number;
    excess: number;
    contributors: { workspace: string; resource: string; product: string; job: string | null; excess: number }[];
  }[] = [];
  let count = 0;
  for (let i = 0; i < window.days; i++) {
    const date = Date.parse(window.start) + i * DAY;
    const day = isoDay(date);
    if (!covered(day)) continue;
    count++;
    const previous = [1, 2, 3, 4].map((j) => isoDay(date - 7 * j * DAY));
    if (!previous.every(covered)) continue;
    const current = daily.get(day) ?? 0;
    const hit = unusual(
      current,
      previous.map((d) => daily.get(d) ?? 0),
      percent,
      floor,
    );
    if (!hit) continue;
    const contributors = [...resources.values()]
      .map(({ days, ...r }) => ({
        ...r,
        excess: (days.get(day) ?? 0) - median(previous.map((d) => days.get(d) ?? 0))!,
      }))
      .filter((r) => r.excess > 0)
      .sort((a, b) => b.excess - a.excess);
    alerts.push({ day, current, ...hit, contributors });
  }
  // An allocation which never appears may have been renamed or redacted.
  // Do not project a healthy zero budget under those circumstances.
  const complete = count === window.days && count > 0 && [...daily.keys()].some((day) => day >= window.start);
  const forecast = complete && count >= 7 ? (actual / count) * window.monthDays : undefined;
  return {
    window,
    actual,
    dbus,
    unpriced,
    count,
    complete,
    forecast,
    byAllocation,
    alerts: alerts.sort((a, b) => b.excess - a.excess),
  };
}

export function regression(prior: number[], current: number[]) {
  if (prior.length < 5 || current.length < 5) return;
  const before = median(prior)!,
    now = median(current)!;
  const delta = now - before;
  return {
    before,
    now,
    delta,
    percent: before > 0 ? (delta / before) * 100 : undefined,
    flag: delta >= 30_000 && now >= before * 1.3,
  };
}

function stats(rows: Rec[]) {
  const successes = rows.filter((r) => ["SUCCEEDED", "FINISHED"].includes(r.outcome ?? ""));
  const field = (k: string) => successes.filter((r) => r[k] != null).map((r) => num(r[k]));
  const durations = field("duration");
  return {
    durations,
    computeIds: new Set(successes.map((r) => r.compute_hash).filter(Boolean)),
    setup: median(field("setup")),
    queued: median(field("queued")),
    shortest: durations.length ? Math.min(...durations) : undefined,
    compute: median(field("compute_wait")),
    capacity: median(field("capacity_wait")),
    execution: median(field("execution")),
    read: median(field("read_bytes")),
    longest: durations.length ? Math.max(...durations) : undefined,
    successes: successes.length,
    failures: rows.filter((r) => ["ERROR", "TIMED_OUT", "FAILED"].includes(r.outcome ?? "")).length,
    cancellations: rows.filter((r) => ["CANCELED", "CANCELLED"].includes(r.outcome ?? "")).length,
    retries: rows.filter((r) => num(r.retry) > 0).length,
  };
}

export function cohorts(rows: Rec[], until: string, truncated: boolean) {
  const cutoff = Date.parse(until) - 7 * DAY;
  const groups = new Map<string, Rec[]>();
  let excluded = 0;
  for (const row of rows) {
    if (
      !row.workspace_id ||
      !Number.isFinite(Number(row.duration)) ||
      num(row.duration) < 0 ||
      num(row.ended) >= Date.parse(until) ||
      num(row.ended) < Date.parse(until) - 35 * DAY ||
      (!row.job_id && (!row.fingerprint || !row.warehouse_id)) ||
      !row.ended ||
      !row.duration ||
      (row.started && num(row.started) < Date.parse(until) - 35 * DAY)
    ) {
      excluded++;
      continue;
    }
    const key = JSON.stringify([row.workspace_id, row.job_id, row.task, row.fingerprint, row.warehouse_id]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const items = [...groups]
    .map(([key, attempts]) => {
      const latest = attempts.reduce((a, b) => (num(a.ended) > num(b.ended) ? a : b));
      const before = stats(attempts.filter((r) => num(r.ended) < cutoff));
      const current = stats(attempts.filter((r) => num(r.ended) >= cutoff));
      const change = truncated ? undefined : regression(before.durations, current.durations);
      const workload = before.read && current.read != null ? Math.abs(current.read / before.read - 1) > 0.3 : false;
      const differentCompute =
        before.computeIds.size > 0 &&
        current.computeIds.size > 0 &&
        (before.computeIds.size !== current.computeIds.size ||
          [...current.computeIds].some((id) => !before.computeIds.has(id)));
      return { key, latest, before, current, change, workload, differentCompute, attempts };
    })
    .sort((a, b) => (b.change?.delta ?? -Infinity) - (a.change?.delta ?? -Infinity));
  return { items, excluded };
}

export type Goal = {
  job: string;
  workspace: string;
  minutes: number;
  deadline: string;
  zone: string;
  weekdays: boolean;
};
let clock: { zone: string; formatter: Intl.DateTimeFormat } | undefined;
// Compare the actual wall time to the scheduled local clock on the start day.
// Intl applies the offset at each instant independently across DST transitions.
export function checkGoal(goal: Goal, start: number, end: number) {
  if (!start || !end || end < start) return;
  if (!goal.deadline && !goal.weekdays)
    return { missed: end - start > goal.minutes * 60_000, expected: goal.minutes + " min" };
  if (clock?.zone !== goal.zone)
    clock = {
      zone: goal.zone,
      formatter: new Intl.DateTimeFormat("en-GB", {
        timeZone: goal.zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
        weekday: "short",
      }),
    };
  const fmt = clock.formatter;
  const parts = (n: number) => Object.fromEntries(fmt.formatToParts(n).map((p) => [p.type, p.value]));
  const a = parts(start),
    b = parts(end);
  const day = (d: Record<string, string>) => [d.year, d.month, d.day].join("-");
  if (goal.weekdays && ["Sat", "Sun"].includes(a.weekday)) return;
  if (!goal.deadline) return { missed: end - start > goal.minutes * 60_000, expected: goal.minutes + " min" };
  const expected = day(a) + " " + goal.deadline;
  return {
    missed: day(b) + " " + [b.hour, b.minute, b.second].join(":") > expected + ":00",
    expected: expected + " " + goal.zone,
  };
}

export function jobUnitCosts(rows: Rec[], runs: Rec[], metric: "usd" | "dbus") {
  const jobs = new Map<
    string,
    { workspace: string; job: string; cost: number; total: number; success: number; failures: number }
  >();
  for (const row of rows) {
    if (!row.job_id) continue;
    const key = JSON.stringify([row.workspace_id, row.job_id]);
    const item = jobs.get(key) ?? {
      workspace: row.workspace_id!,
      job: row.job_id,
      cost: 0,
      total: 0,
      success: 0,
      failures: 0,
    };
    item.cost += num(row[metric]);
    jobs.set(key, item);
  }
  for (const row of runs) {
    const item = jobs.get(JSON.stringify([row.workspace_id, row.job_id]));
    if (!item) continue;
    if (row.outcome === "SKIPPED") continue;
    item.total++;
    if (row.outcome === "SUCCEEDED") item.success++;
    if (["ERROR", "TIMED_OUT", "FAILED"].includes(row.outcome!)) item.failures++;
  }
  return [...jobs.values()]
    .map((j) => ({
      ...j,
      perRun: j.total ? j.cost / j.total : undefined,
      perSuccess: j.success ? j.cost / j.success : undefined,
    }))
    .sort((a, b) => b.cost - a.cost);
}
