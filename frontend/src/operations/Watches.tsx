import { useEffect, useRef, useState } from "react";
import { DesktopService, InsightsService, WorkspaceService, type OperationsIdentity } from "../../bindings/dbx-desktop";
import { records } from "../insights/model";
import { enabled } from "../shared/features";
import { sameIdentity, type ResourceRef } from "../shared/resource";
import { regionHealth } from "../status/health";
import type { CloudStatusState } from "../status/useCloudStatus";
import { due, scheduledSQLAllowed, sqlReading, type Incident, type Monitor, type Reading, type Rule } from "./alerts";
import { DAY, period, type Alias } from "./model";
import { budgetWindow, type Budget, type Goal } from "./trends";
import type { Context } from "./useReport";
import { runReport } from "./reportRequest";
import { addRule, change, record, update, useMonitors } from "./watchStore";

type Props = { aliases: Alias[]; cloud?: CloudStatusState; onOpen: (ref: ResourceRef) => void };
const time = (at?: number) => (at ? new Date(at).toLocaleString() : "Never");
const identity = ({ profile, user, workspaceId }: OperationsIdentity) => ({ profile, user, workspaceId });
const failure = new Set(["FAILED", "TIMEDOUT", "TIMED_OUT", "INTERNAL_ERROR", "ERROR"]);
const paused = (gap: string): Reading => ({ gap, at: Date.now() });

function available(rule: Rule, aliases: Alias[]) {
  const target = aliases.find((a) => sameIdentity(rule.who, a));
  if (!target) return false;
  switch (rule.kind) {
    case "job":
    case "pipeline":
      return target.canOpen && enabled("D1");
    case "budget":
      return enabled("O2");
    case "deadline":
      return enabled("O3");
    case "region":
      return rule.target === target.cloud + "/" + target.region;
  }
}

async function evaluate(rule: Rule, cloud: Props["cloud"], signal: AbortSignal): Promise<Reading> {
  const wait = async <T,>(p: PromiseLike<T> & { cancel: () => unknown }) => {
    const abort = () => {
      void p.cancel();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await p;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
  const { who, target, kind } = rule;
  const now = Date.now();
  if (kind === "job") {
    const r = await wait(
      WorkspaceService.JobActivity(who, { kind: "runs", jobId: target, from: now - DAY, to: now, token: "" }),
    );
    const events = (r.rows ?? [])
      .filter((j) => j.jobId === target && failure.has(j.state) && j.end >= rule.created)
      .map((j) => ({ event: j.end, key: j.id + ":" + j.attempt + ":" + j.end, ref: j.id }));
    return {
      at: Date.now(),
      source: r.fetchedAt,
      events,
      gap: r.next ? "Only the latest 25 runs checked" : undefined,
    };
  }
  if (kind === "pipeline") {
    const r = await wait(WorkspaceService.InspectJob(who, target, true));
    const events = (r.attempts ?? [])
      .filter((u) => failure.has(u.state) && u.start >= rule.created)
      .map((u) => ({ event: u.start, key: u.id, ref: target }));
    return {
      at: Date.now(),
      source: r.fetchedAt,
      events,
      gap: r.partial ? "Only recent updates available" : undefined,
    };
  }
  if (kind === "region") {
    const [provider, region] = target.split("/");
    const feed = cloud?.providers.find((p) => p.id === provider);
    const r = feed?.regions?.find((r) => r.id === region || r.name === region);
    const health = regionHealth(feed, r?.id ?? "", now);
    if (!feed || health === "unknown") return paused("Public status unavailable");
    return {
      at: now,
      source: feed.fetchedAt,
      events: ["outage", "degraded", "security"].includes(health) ? [{ key: target, event: feed.fetchedAt }] : [],
    };
  }
  if (!scheduledSQLAllowed(rule) || !rule.warehouse || !rule.ids?.length) return paused("Scheduled SQL is disabled");
  const list = await wait(InsightsService.OperationsWarehouses(who));
  if (!list?.some((w) => w.id === rule.warehouse && w.state === "RUNNING"))
    return paused("Monitoring paused. Warehouse stopped or unavailable");
  if (signal.aborted) return paused("Check cancelled");
  const { from, until } = rule.budget ? budgetWindow(now) : period(35, now);
  const metric = rule.budget ? (rule.budget.metric === "usd" ? "budget.usd" : "budget.dbu") : "trend.jobs";
  const { result } = await wait(
    runReport(who, rule.warehouse, metric, { from, until, ids: rule.ids, tag: rule.budget?.tag }),
  );
  return sqlReading(rule, records(result), until, result.truncated, Date.now());
}

// One timer for all rules, two concurrent sources at most. Do not reconnect,
// retrigger a pending rule, or backfill a queue of checks after wake-up.
function useScheduler(monitors: Monitor[], props: Props) {
  const state = useRef({ monitors, props });
  state.current = { monitors, props };
  const pending = useRef(new Map<string, AbortController>());
  useEffect(() => {
    for (const [id, controller] of pending.current) {
      const monitor = monitors.find((m) => m.rule.id === id);
      if (!monitor || !monitor.rule.minutes || !available(monitor.rule, props.aliases)) controller.abort();
    }
  }, [monitors, props.aliases]);
  useEffect(() => {
    const active = pending.current;
    const check = () => {
      const { monitors, props } = state.current;
      // Oldest due rule first, to avoid starving checks with longer SQL.
      const ordered = [...monitors].sort((a, b) => (a.checked ?? 0) - (b.checked ?? 0));
      for (const monitor of ordered) {
        const { rule } = monitor;
        if (active.size >= 2) break;
        if (!due(monitor, Date.now()) || active.has(rule.id)) continue;
        if (!available(rule, props.aliases)) {
          // A missing identity is a gap, not a completed check. Retry on
          // the next tick after reconnect, without starting a new interval.
          const gap = "Check profile, identity and feature access";
          if (monitor.gap !== gap) update(rule.id, (m) => ({ ...m, gap, lastGap: Date.now() }));
          continue;
        }
        const controller = new AbortController();
        active.set(rule.id, controller);
        evaluate(rule, props.cloud, controller.signal)
          .catch(() => paused("Monitoring paused. Source unavailable or access denied"))
          .then((r) => {
            if (!controller.signal.aborted && available(rule, state.current.props.aliases)) record(rule, r);
          })
          .finally(() => {
            if (active.get(rule.id) === controller) active.delete(rule.id);
          });
      }
    };
    // Let the initial connection snapshot settle. A discarded StrictMode
    // mount must not schedule a second statement on startup.
    const initial = window.setTimeout(check, 1000);
    const timer = window.setInterval(check, 15_000);
    window.addEventListener("focus", check);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      active.forEach((c) => c.abort());
      active.clear();
    };
  }, []);
}

export function SQLRule({
  context,
  budget,
  goal,
  preview,
}: {
  context: Context;
  budget?: Budget;
  goal?: Goal;
  preview?: boolean;
}) {
  const [notify, delivery] = useState(false);
  const [scheduled, allow] = useState(false);
  const [minutes, set] = useState(60);
  const [status, show] = useState("");
  const target = goal ? goal.workspace + " / " + goal.job : context.scope.ids.join(", ");
  const add = () => {
    const rule: Rule = {
      kind: budget ? "budget" : "deadline",
      who: identity(context.who),
      target,
      created: Date.now(),
      notify,
      warehouse: context.warehouse,
      scheduledSQL: scheduled,
      minutes: scheduled ? minutes : 0,
      ids: context.scope.ids,
      budget,
      goal,
      zone: goal?.zone ?? "UTC",
      id: crypto.randomUUID(),
    };
    show(addRule(rule) ? "Enabled. Manage this rule in Alerts and incidents." : "Limit reached. Remove a rule first.");
    allow(false);
  };
  return (
    <details>
      <summary>Watch {goal ? "new misses" : "budget threshold"}</summary>
      <p>
        Preview from visible history ·{" "}
        {preview === undefined ? "Insufficient coverage" : preview ? "Condition met" : "No match"}. Checks use{" "}
        {budget ? "billing" : "job history"} SQL when you refresh this report for {target} on {context.who.profile} /{" "}
        {context.warehouse}.
      </p>
      <div className="row">
        <label>
          <input type="checkbox" checked={notify} onChange={(e) => delivery(e.target.checked)} /> Notify in background
        </label>
        <label>
          <input type="checkbox" checked={scheduled} onChange={(e) => allow(e.target.checked)} /> Also schedule paid SQL
        </label>
        {scheduled && (
          <>
            <label>
              Every{" "}
              <input
                className="input"
                type="number"
                min={15}
                max={1440}
                value={minutes}
                onChange={(e) => set(Number(e.target.value))}
              />{" "}
              min
            </label>
            <span>Running warehouse only · two-minute SQL timeout · charges apply</span>
          </>
        )}
        <button
          className="btn small"
          disabled={scheduled && (!Number.isInteger(minutes) || minutes < 15 || minutes > 1440)}
          onClick={add}
        >
          {scheduled ? "Enable scheduled SQL" : "Enable on report refresh"}
        </button>
        <span role="status">{status}</span>
      </div>
    </details>
  );
}

function NewWatch({ aliases }: Props) {
  const [profile, pick] = useState("");
  const [kind, select] = useState<"job" | "pipeline" | "region">("job");
  const [input, edit] = useState("");
  const [minutes, set] = useState(1);
  const [notify, delivery] = useState(false);
  const [status, show] = useState("");
  const alias = aliases.find((a) => a.profile === profile);
  const target = kind === "region" ? alias?.cloud + "/" + alias?.region : input.trim();
  const valid =
    alias &&
    (kind === "region"
      ? !!(alias.cloud && alias.region)
      : alias.canOpen && (kind === "job" ? /^[1-9]\d{0,18}$/ : /^[a-zA-Z0-9_-]{1,100}$/).test(target));
  const add = () => {
    if (!alias || !valid) return;
    const rule: Rule = {
      id: crypto.randomUUID(),
      created: Date.now(),
      kind,
      minutes: kind === "region" ? 1 : minutes,
      notify,
      who: identity(alias),
      target,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    show(addRule(rule) ? "Watch enabled." : "Limit reached. Remove a rule first.");
    edit("");
  };
  return (
    <>
      <div className="row">
        <select className="input" aria-label="Watch profile" value={profile} onChange={(e) => pick(e.target.value)}>
          <option value="">Choose profile</option>
          {aliases.map((a) => (
            <option key={a.profile} value={a.profile}>
              {a.profile} · {a.workspaceId} · {a.user}
            </option>
          ))}
        </select>
        <select
          className="input"
          aria-label="Alert condition"
          value={kind}
          onChange={(e) => {
            select(e.target.value as typeof kind);
            edit("");
          }}
        >
          <option value="job">Failed job attempt</option>
          <option value="pipeline">Failed pipeline update</option>
          <option value="region">Regional degradation</option>
        </select>
        {kind === "region" ? (
          <span>{valid ? target : "Set cloud and region attributes first."}</span>
        ) : (
          <>
            <input
              className="input"
              value={input}
              placeholder={kind === "job" ? "Job ID" : "Pipeline ID"}
              aria-label="Resource ID"
              onChange={(e) => edit(e.target.value)}
            />
            <label>
              Every{" "}
              <input
                type="number"
                className="input"
                min={1}
                max={1440}
                value={minutes}
                onChange={(e) => set(Number(e.target.value))}
              />{" "}
              min
            </label>
          </>
        )}
        <label>
          <input type="checkbox" checked={notify} onChange={(e) => delivery(e.target.checked)} /> Notify in background
        </label>
        <button
          className="btn small"
          disabled={!valid || (kind !== "region" && (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440))}
          onClick={add}
        >
          Enable watch
        </button>
        <span role="status">{status}</span>
      </div>
      <p className="muted">
        {kind === "region"
          ? "Public status feed, checked every minute."
          : kind === "job"
            ? "Jobs API, latest 25 runs started in the past day."
            : "Pipelines API, recent updates started after enabling."}{" "}
        No warehouse required. Example · five observations of the same failure create one incident. Enable budget or
        deadline rules from Investigate trends.
      </p>
    </>
  );
}

function summary(r: Rule) {
  if (r.budget)
    return `Budget exceeds ${r.budget.threshold} ${r.budget.metric.toUpperCase()} · ${r.budget.product || "all products"} · ${r.budget.tag || "no tag"} ${r.budget.allocation}`;
  if (r.goal)
    return `Job due ${r.goal.deadline || "within " + r.goal.minutes + " min"} · ${r.goal.weekdays ? "weekdays" : "daily"}`;
  return {
    job: "Job failure",
    pipeline: "Pipeline failure",
    region: "Regional degradation",
    deadline: "Deadline",
    budget: "Budget",
  }[r.kind];
}

function IncidentRow({
  rule,
  i,
  onOpen,
  aliases,
}: {
  rule: Rule;
  i: Incident;
  onOpen: Props["onOpen"];
  aliases: Alias[];
}) {
  const updateStatus = (status: Incident["status"]) =>
    update(rule.id, (m) => ({
      ...m,
      history: m.history.map((row) =>
        row.id === i.id
          ? { ...row, status, snoozedUntil: status === "snoozed" ? Date.now() + 3_600_000 : undefined }
          : row,
      ),
    }));
  // Never choose among ambiguous identities when a reporting workspace differs.
  const workspaceId = rule.goal?.workspace ?? rule.who.workspaceId;
  const [profile, pick] = useState("");
  const candidates = aliases.filter((a) => a.workspaceId === workspaceId && a.canOpen);
  const target =
    rule.goal && workspaceId !== rule.who.workspaceId
      ? candidates.find((a) => a.profile === profile)
      : candidates.find((a) => sameIdentity(rule.who, a));
  return (
    <div className="row">
      <strong>
        {i.status}
        {i.snoozedUntil && " until " + time(i.snoozedUntil)}
      </strong>
      <span>
        Event {time(i.event)} · First seen {time(i.first)} · Last seen {time(i.checked)}
      </span>
      {i.ref && rule.goal && workspaceId !== rule.who.workspaceId && (
        <select
          className="input"
          aria-label="Select incident workspace profile"
          value={profile}
          onChange={(e) => pick(e.target.value)}
        >
          <option value="">{candidates.length ? "Choose investigation profile" : "Report only"}</option>
          {candidates.map((a) => (
            <option key={a.profile} value={a.profile}>
              {a.profile} · {a.user} · {a.workspaceId}
            </option>
          ))}
        </select>
      )}
      {i.ref && target && (
        <button
          className="btn small"
          onClick={() =>
            onOpen({
              ...identity(target),
              kind: rule.kind === "pipeline" ? "pipeline" : "run",
              id: i.ref!,
              attempt: rule.kind === "pipeline" ? i.id : undefined,
              parent: rule.goal?.job ?? rule.target,
            })
          }
        >
          Investigate {i.ref}
        </button>
      )}
      {i.status !== "resolved" && (
        <>
          <button className="btn small" onClick={() => updateStatus("acknowledged")}>
            Acknowledge
          </button>
          <button className="btn small" onClick={() => updateStatus("snoozed")}>
            Snooze 1h
          </button>
          <button className="btn small" onClick={() => updateStatus("resolved")}>
            Resolve
          </button>
        </>
      )}
    </div>
  );
}

export function Watches(props: Props) {
  const monitors = useMonitors();
  useScheduler(monitors, props);
  const [permission, set] = useState("Checking notification access…");
  const check = () =>
    DesktopService.State()
      .then((s) =>
        set(
          s.preferences.notifications && s.notificationsAllowed && s.notificationsAvailable
            ? "Desktop delivery allowed"
            : "In-app only. Enable notifications in Settings and system preferences.",
        ),
      )
      .catch(() => set("Desktop delivery unavailable."));
  useEffect(() => {
    void check();
  }, []);
  const count = monitors
    .filter((m) => available(m.rule, props.aliases))
    .reduce((n, m) => n + m.history.filter((i) => i.status === "open").length, 0);
  return (
    <details className="card card-body">
      <summary>
        Alerts and incidents · {count} open · {monitors.length} rules
      </summary>
      <div className="ops-stack">
        <NewWatch {...props} />
        <div className="row">
          {permission}
          <button className="btn small" onClick={check}>
            Check permission
          </button>
        </div>
        <p className="muted">
          Checks run locally, including in the tray. Quitting, sleeping and losing connectivity interrupt monitoring.
          After a gap, recent events may be missing. The latest 100 incidents per rule stay on this device.
        </p>
        {monitors.map(({ rule, history, checked, lastGap, gap, source, deliveryFailed }) => {
          const connected = available(rule, props.aliases);
          return (
            <div className="ops-live" key={rule.id}>
              <div className="row">
                <strong>
                  {rule.who.profile} · {connected ? summary(rule) + " · " + rule.target : "Paused rule"}
                </strong>
                <button
                  className="btn small"
                  onClick={() => {
                    if (window.confirm("Remove this rule and its local incident history?"))
                      change(monitors.filter((m) => m.rule.id !== rule.id));
                  }}
                >
                  Remove
                </button>
              </div>
              <span>
                {rule.minutes ? "Every " + rule.minutes + " min" : "On report refresh"} · {rule.zone} ·{" "}
                {rule.notify ? "Desktop and in-app" : "In-app"}
                {connected && rule.warehouse && " · SQL warehouse " + rule.warehouse} · Last check {time(checked)} ·
                Source {time(source)}
              </span>
              {!connected && <span>Paused · reconnect the matching profile or enable the feature.</span>}
              {connected && (rule.kind === "budget" || rule.kind === "deadline") && rule.minutes > 0 && (
                <button
                  className="btn small"
                  onClick={() => update(rule.id, (m) => ({ ...m, rule: { ...rule, minutes: 0, scheduledSQL: false } }))}
                >
                  Disable scheduled SQL
                </button>
              )}
              {gap && <span className="bad-text">Coverage gap · {gap}</span>}
              {lastGap && <span className="muted">Last gap {time(lastGap)}</span>}
              {deliveryFailed && <span>Desktop delivery failed. Check permissions.</span>}
              {connected &&
                history.map((i) => (
                  <IncidentRow key={i.id} rule={rule} i={i} aliases={props.aliases} onOpen={props.onOpen} />
                ))}
            </div>
          );
        })}
      </div>
    </details>
  );
}
