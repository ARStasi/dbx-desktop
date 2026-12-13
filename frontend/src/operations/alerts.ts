import type { OperationsIdentity } from "../../bindings/dbx-desktop";
import { num, type Rec } from "../insights/model.ts";
import { budget, checkGoal, type Budget, type Goal } from "./trends.ts";

export type Rule = {
  id: string;
  who: OperationsIdentity;
  kind: "job" | "pipeline" | "region" | "budget" | "deadline";
  target: string;
  zone: string;
  minutes: number;
  notify: boolean;
  created: number;
  scheduledSQL?: boolean;
  warehouse?: string;
  ids?: string[];
  budget?: Budget;
  goal?: Goal;
};
export type Incident = {
  id: string;
  first: number;
  checked: number;
  event: number;
  ref?: string;
  status: "open" | "acknowledged" | "resolved" | "snoozed";
  snoozedUntil?: number;
};
export type Observation = { key: string; event: number; ref?: string };
export type Reading = { at: number; source?: number; events?: Observation[]; gap?: string };
export type Monitor = {
  rule: Rule;
  checked?: number;
  source?: number;
  lastGood?: number;
  gap?: string;
  lastGap?: number;
  history: Incident[];
  activeThreshold?: string;
  deliveryFailed?: boolean;
};

export function observed(current: Monitor, reading: Reading) {
  const { at, source, events, gap } = reading;
  const interval = current.rule.minutes * 60000;
  const missed = interval > 0 && at - (current.checked ?? current.rule.created) > interval * 2;
  const next: Monitor = { ...current, checked: at, gap, lastGap: gap || missed ? at : current.lastGap };
  if (!events) return { next, notify: false };
  next.source = source;
  if (!gap) next.lastGood = at;
  const threshold = current.rule.kind === "region" || current.rule.kind === "budget";
  // Only a healthy measurement can rearm a threshold. An unavailable source
  // and a manually resolved incident both leave the old episode latched.
  if (threshold && !events.length && !gap) next.activeThreshold = undefined;
  let notify = false;
  const history = current.history.map((i) => ({ ...i }));
  const retainedFloor = history.length >= 100 ? Math.min(...history.map((i) => i.event)) : -Infinity;
  for (const event of events) {
    let id = event.key;
    if (threshold) {
      id = next.activeThreshold ?? String(at);
      next.activeThreshold = id;
    }
    const found = history.find((i) => i.id === id);
    if (found) {
      found.checked = at;
      if (found.status === "snoozed" && (found.snoozedUntil ?? 0) <= at) {
        found.status = "open";
        delete found.snoozedUntil;
      }
    } else {
      // A 35-day refresh may contain more attempts than the retained
      // history. An evicted old attempt is not a new incident.
      if (!threshold && event.event <= retainedFloor) continue;
      history.push({ id, first: at, checked: at, event: event.event, ref: event.ref, status: "open" });
      notify = true;
    }
  }
  next.history = history.sort((a, b) => b.event - a.event).slice(0, 100);
  return { next, notify: notify && current.rule.notify };
}

export function sqlReading(rule: Rule, rows: Rec[], until: string, truncated: boolean, at: number): Reading {
  const incomplete = { at, gap: "Incomplete report" };
  if (truncated || !rows.length) return incomplete;
  const source = Math.max(...rows.map((r) => num(r.latest || r.ended)));
  if (rule.budget && rule.ids) {
    const value = budget(rows, rule.ids, until, rule.budget, false);
    if (!value.complete) return incomplete;
    return { at, source, events: value.actual > rule.budget.threshold ? [{ key: "budget", event: source }] : [] };
  }
  if (rule.goal) {
    const g = rule.goal;
    const attempts = rows.filter(
      (r) => r.workspace_id === g.workspace && r.job_id === g.job && r.outcome !== "SKIPPED",
    );
    if (!attempts.length) return incomplete;
    const latest = Math.max(...attempts.map((r) => num(r.ended)));
    const events = attempts
      .filter((r) => checkGoal(g, num(r.started), num(r.ended))?.missed && num(r.ended) >= rule.created)
      .map((r) => ({ key: r.run_id + ":" + r.ended, ref: r.run_id!, event: num(r.ended) }));
    return { at, source: latest, events };
  }
  return incomplete;
}

export function scheduledSQLAllowed(rule: Rule) {
  return (
    ((rule.kind === "budget" && !!rule.budget) || (rule.kind === "deadline" && !!rule.goal)) &&
    rule.scheduledSQL === true &&
    !!rule.warehouse &&
    !!rule.ids?.length &&
    Number.isInteger(rule.minutes) &&
    rule.minutes >= 15 &&
    rule.minutes <= 1440
  );
}
export function due({ rule, checked }: Monitor, now: number) {
  if (!Number.isInteger(rule.minutes) || rule.minutes < 1 || rule.minutes > 1440) return false;
  if ((rule.kind === "budget" || rule.kind === "deadline") && !scheduledSQLAllowed(rule)) return false;
  return checked === undefined || now - checked >= rule.minutes * 60000;
}
