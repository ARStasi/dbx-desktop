import { useSyncExternalStore } from "react";
import { DesktopService } from "../../bindings/dbx-desktop";
import { enabled } from "../shared/features";
import { observed, sqlReading, type Monitor, type Reading, type Rule } from "./alerts";
import type { Context } from "./useReport";
import type { Rec } from "../insights/model";
import { period } from "./model";
import { budgetWindow } from "./trends";

const key = "dbx.watch.v1";
function load(): Monitor[] {
  try {
    const items = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(items) ? items.filter((m) => m?.rule?.who && Array.isArray(m.history)).slice(0, 10) : [];
  } catch {
    return [];
  }
}
let monitors = load();
const listeners = new Set<() => void>();
const snapshot = () => monitors;
export function useMonitors() {
  return useSyncExternalStore((cb) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }, snapshot);
}
export function change(next: Monitor[]) {
  localStorage.setItem(key, JSON.stringify(next));
  localStorage.setItem("dbx.watch.enabled", String(next.length > 0));
  monitors = next;
  listeners.forEach((fn) => fn());
}
export function addRule(rule: Rule) {
  if (monitors.length >= 10) return false;
  change([...monitors, { rule, history: [] }]);
  return true;
}
export function update(id: string, f: (m: Monitor) => Monitor) {
  change(monitors.map((m) => (m.rule.id === id ? f(m) : m)));
}
export function record(rule: Rule, reading: Reading) {
  const m = monitors.find((m) => m.rule.id === rule.id);
  if (!m || !enabled("O1") || !enabled("X2")) return;
  if (m.checked && m.checked > reading.at) return;
  const { next, notify } = observed(m, reading);
  update(rule.id, () => next);
  if (notify)
    DesktopService.NotifyIncident()
      .then(() => update(rule.id, (c) => ({ ...c, deliveryFailed: false })))
      .catch(() => update(rule.id, (c) => ({ ...c, deliveryFailed: true })));
}

export function reportReading({ who, scope, warehouse }: Context, metric: string, rows: Rec[], truncated: boolean) {
  if (!enabled("X2")) return;
  for (const { rule } of monitors) {
    if (
      rule.who.profile !== who.profile ||
      rule.who.user !== who.user ||
      rule.who.workspaceId !== who.workspaceId ||
      rule.warehouse !== warehouse ||
      JSON.stringify([...(rule.ids ?? [])].sort()) !== JSON.stringify([...scope.ids].sort())
    )
      continue;
    const window = rule.budget ? budgetWindow() : period(35);
    if (scope.from !== window.from || scope.until !== window.until) continue;
    if (rule.budget) {
      if (
        !enabled("O2") ||
        metric !== (rule.budget.metric === "usd" ? "budget.usd" : "budget.dbu") ||
        rule.budget.tag !== scope.tag
      )
        continue;
    } else if (!enabled("O3") || !rule.goal || metric !== "trend.jobs") continue;
    record(rule, sqlReading(rule, rows, scope.until, truncated, Date.now()));
  }
}
