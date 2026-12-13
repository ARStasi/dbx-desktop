import { useEffect, useMemo, useState, type ReactNode } from "react";
import { fmtBytes, fmtNumber, fmtSeconds, fmtUSD, num, type Rec } from "../insights/model";
import { enabled } from "../shared/features";
import { period, type Alias } from "./model";
import { ProjectService, WorkspaceService, type DeploymentContext } from "../../bindings/dbx-desktop";
import { openExternal } from "../lib";
import { budget, budgetWindow, checkGoal, cohorts, jobUnitCosts, type Budget, type Goal } from "./trends";
import { useReport, type Context, type Section } from "./useReport";
import { SQLRule } from "./Watches";

type Props = {
  context: Context;
  aliases: Map<string, Alias[]>;
  link: (workspace: string, job: string, from: string, until: string, run?: string) => ReactNode;
};

function stored<T>(key: string, fallback: T): T {
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(key) ?? "{}") };
  } catch {
    return fallback;
  }
}

function Source({ result }: { result?: Section }) {
  if (!result) return null;
  if (result.loading) return <span role="status">Running…</span>;
  if (result.error)
    return (
      <span role="alert" className="bad-text">
        {result.error}
      </span>
    );
  return (
    <span className="muted">
      Fetched {new Date(result.at!).toLocaleString()} · {result.rows?.length} rows
      {result.truncated && " · Truncated. Narrow the scope to compare."}
    </span>
  );
}

export function Trends(props: Props) {
  const { who, scope, warehouse } = props.context;
  const key = JSON.stringify([who.profile, who.user, who.workspaceId, [...scope.ids].sort()]);
  const [show, set] = useState<"cost" | "perf" | null>(null);
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Investigate trends</h2>
          <p className="muted">
            Separate SQL reports on {who.profile} / {warehouse}. Warehouse charges apply.
          </p>
        </div>
        <div className="row">
          {enabled("O2") && (
            <button className="btn" aria-pressed={show === "cost"} onClick={() => set(show === "cost" ? null : "cost")}>
              Monthly budget
            </button>
          )}
          {enabled("O3") && (
            <button className="btn" aria-pressed={show === "perf"} onClick={() => set(show === "perf" ? null : "perf")}>
              Performance
            </button>
          )}
        </div>
      </div>
      {show === "cost" && enabled("O2") && <BudgetPanel {...props} prefKey={"dbx.budget." + key} />}
      {show === "perf" && enabled("O3") && (
        <Performance key={period(35).until} {...props} prefKey={"dbx.goal." + key} />
      )}
    </section>
  );
}

const defaults: Budget = {
  metric: "dbus",
  threshold: 0,
  tag: "",
  product: "",
  allocation: "",
  percent: 30,
  floor: 10,
};

function BudgetPanel({ prefKey, ...props }: Props & { prefKey: string }) {
  const [params, set] = useState(() => stored(prefKey, defaults));
  const [saved, save] = useState("");
  const update = (patch: Partial<Budget>) => {
    set({ ...params, ...patch });
    save("");
  };
  const valid =
    params.threshold > 0 &&
    params.floor >= 0 &&
    params.percent >= 0 &&
    (!params.tag || /^[a-zA-Z0-9_. -]{1,80}$/.test(params.tag));
  const window = budgetWindow();
  return (
    <div className="card-body ops-stack">
      <p className="muted">
        Complete UTC days since {window.start}, with four prior matching weekdays. Billing records can arrive late. USD
        uses estimated list prices at usage time, excluding unpriced usage. Actual invoices may differ.
      </p>
      <div className="row">
        <label>
          Unit{" "}
          <select
            className="input"
            value={params.metric}
            onChange={(e) =>
              update({
                metric: e.target.value as Budget["metric"],
                threshold: 0,
                floor: e.target.value === "usd" ? -1 : 10,
              })
            }
          >
            <option value="dbus">DBU</option>
            <option value="usd">USD list price</option>
          </select>
        </label>
        <label>
          Budget{" "}
          <input
            className="input"
            type="number"
            min="0"
            value={params.threshold || ""}
            onChange={(e) => update({ threshold: Number(e.target.value) })}
          />
        </label>
        <label>
          Tag key{" "}
          <input
            className="input"
            placeholder="Optional"
            value={params.tag}
            onChange={(e) => update({ tag: e.target.value, allocation: "" })}
          />
        </label>
        <label>
          Increase %{" "}
          <input
            className="input"
            type="number"
            min="0"
            value={params.percent}
            onChange={(e) => update({ percent: Number(e.target.value) })}
          />
        </label>
        <label>
          Excess floor{" "}
          <input
            className="input"
            type="number"
            min="0"
            value={params.floor < 0 ? "" : params.floor}
            onChange={(e) => update({ floor: e.target.value === "" ? -1 : Number(e.target.value) })}
          />
        </label>
        <button
          className="btn small"
          disabled={!valid}
          onClick={() => {
            localStorage.setItem(prefKey, JSON.stringify(params));
            save("Saved locally for this scope.");
          }}
        >
          Save budget
        </button>
        <span className="muted">
          {saved || (!valid ? "Enter a positive budget and nonnegative thresholds. Use a simple tag key." : "")}
        </span>
      </div>
      <CostResults
        {...props}
        key={JSON.stringify([params.tag, params.metric, window.until])}
        valid={valid}
        params={params}
        update={update}
      />
    </div>
  );
}

function CostResults({
  context,
  params,
  update,
  valid,
  link,
  aliases,
}: Props & { params: Budget; update: (patch: Partial<Budget>) => void; valid: boolean }) {
  const {
    scope: { ids },
  } = context;
  const { from, until, start } = budgetWindow();
  const metric = params.metric === "usd" ? "budget.usd" : "budget.dbu";
  const { sections, run, cancel, busy } = useReport(context);
  const report = sections[metric];
  const jobs = sections["trend.jobs"];
  const utilization = sections["budget.utilization"];
  const result = useMemo(
    () => budget(report?.rows ?? [], ids, until, params, !!report?.truncated),
    [report, ids, until, params],
  );
  const { count, actual, complete, forecast, window, unpriced, dbus, byAllocation, alerts } = result;
  const products = Array.from(new Set((report?.rows ?? []).map((r) => r.product).filter(Boolean)));
  const format = (n: number) => (params.metric === "usd" ? fmtUSD(n) : fmtNumber(n, 2) + " DBUs");
  const currentRows = (report?.rows ?? []).filter(
    (r) =>
      r.usage_date! >= start &&
      (!params.product || params.product === r.product) &&
      (!params.allocation || params.allocation === JSON.stringify(r.allocation)),
  );
  const units = complete && jobs?.rows && !jobs.truncated ? jobUnitCosts(currentRows, jobs.rows, params.metric) : [];
  const total = [...byAllocation.values()].reduce((s, n) => s + n, 0);
  const unknown = byAllocation.get(null) ?? 0;
  const options = [...byAllocation.keys()];
  return (
    <>
      <div className="row">
        <button
          className="btn"
          disabled={!valid || busy}
          onClick={() => run(metric, { ids, from, until, tag: params.tag })}
        >
          Run billing SQL
        </button>
        {busy && (
          <button className="btn small" onClick={cancel}>
            Cancel
          </button>
        )}
        <Source result={report} />
      </div>
      {report?.rows && (
        <>
          <div className="row">
            <label>
              Product{" "}
              <select
                className="input"
                value={params.product}
                onChange={(e) => update({ product: e.target.value, allocation: "" })}
              >
                <option value="">All products</option>
                {params.product && !products.includes(params.product) && (
                  <option value={params.product}>{params.product} · no facts</option>
                )}
                {products.map((p) => (
                  <option key={p} value={p!}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            {params.tag && (
              <label>
                Allocation{" "}
                <select
                  className="input"
                  value={params.allocation}
                  onChange={(e) => update({ allocation: e.target.value })}
                >
                  <option value="">All values</option>
                  {params.allocation && !options.some((t) => JSON.stringify(t) === params.allocation) && (
                    <option value={params.allocation}>Saved value · no facts</option>
                  )}
                  {options.map((t) => (
                    <option key={JSON.stringify(t)} value={JSON.stringify(t)}>
                      {t ?? "Unallocated"}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <span>
              {count} / {window.days} days with priced or DBU observations for every workspace
            </span>
          </div>
          <div>
            <strong>
              {complete ? "Month to date" : "Partial month"} · {format(actual)}
            </strong>
            {valid && complete && <> · Actual minus budget {format(actual - params.threshold)}</>}
            {params.metric === "usd" && (
              <>
                {" "}
                · {fmtNumber(dbus, 2)} DBUs · {unpriced} unpriced usage records
              </>
            )}
            <p>
              {forecast !== undefined && valid
                ? `Forecast ${format(forecast)} = ${format(actual)} ÷ ${count} × ${window.monthDays} days · Projected variance ${format(forecast - params.threshold)}`
                : "Forecast needs a budget and at least seven complete days without gaps or missing prices."}
            </p>
          </div>
          {params.tag && (
            <details>
              <summary>
                Attribution across all {params.tag} values ·{" "}
                {total > 0 ? fmtNumber((1 - unknown / total) * 100, 1) + "% allocated" : "Unknown coverage"}
              </summary>
              {[...byAllocation].map(([value, n]) => (
                <div key={JSON.stringify(value)}>
                  {value ?? "Unallocated"} · {format(n)}
                </div>
              ))}
            </details>
          )}
          <div>
            <strong>Largest increases</strong>
            <p className="muted">
              Compared with the median of four previous matching weekdays. Both thresholds must be exceeded. Missing
              days are excluded.
            </p>
            {valid &&
              alerts.map((a) => (
                <details key={a.day}>
                  <summary>
                    {a.day} · {format(a.current)} vs {a.baseline === 0 ? "new usage" : format(a.baseline)} · +
                    {format(a.excess)}
                  </summary>
                  {a.contributors.slice(0, 10).map((c, i) => (
                    <div className="row" key={i}>
                      {c.workspace} · {c.product} · {c.resource} · +{format(c.excess)}{" "}
                      {c.job && link(c.workspace, c.job, start, until)}
                    </div>
                  ))}
                </details>
              ))}
            {valid && !alerts.length && <span>No qualifying increases in comparable observations.</span>}
          </div>
          {complete && (
            <div className="row">
              <button
                className="btn small"
                disabled={busy}
                onClick={() => run("trend.jobs", { ids, from: start, until })}
              >
                Run job history SQL for unit costs
              </button>
              <Source result={jobs} />
            </div>
          )}
          {units.length > 0 && (
            <details>
              <summary>Job attribution · same-period usage per completion</summary>
              <p className="muted">
                Estimates use attributed usage divided by visible attempts. Shared compute, late billing and jobs
                crossing the period affect confidence.
              </p>
              {units.map((u) => (
                <div className="row" key={u.workspace + ":" + u.job}>
                  {link(u.workspace, u.job, start, until)} · {format(u.cost)} · {u.failures} failures ·
                  {u.perRun === undefined ? " —" : " " + format(u.perRun)} per completion ·{" "}
                  {u.perSuccess === undefined ? "—" : format(u.perSuccess)} per success
                </div>
              ))}
            </details>
          )}
          {window.days > 0 && (
            <details>
              <summary>Low worker CPU candidates · all classic clusters in the selected workspaces</summary>
              <p>
                From {start} to {until} exclusive, UTC. Across all tags and products. Requires at least 60 observed
                worker minutes and mean user + system CPU under 10%. Inspect memory, I/O and coverage before drawing
                conclusions.
              </p>
              <div className="row">
                <button
                  className="btn small"
                  disabled={busy}
                  onClick={() => run("budget.utilization", { ids, from: start, until })}
                >
                  Run utilization and owner SQL
                </button>
                <Source result={utilization} />
              </div>
              {utilization?.rows?.length === 0 && <span>No visible matching clusters.</span>}
              {utilization?.rows?.map((r) => (
                <div key={r.workspace_id + ":" + r.cluster_id} className="row">
                  {r.workspace_id} · {r.owned_by || "Owner unavailable"} · {r.samples} worker minutes ·{" "}
                  {fmtNumber(num(r.cpu), 1)}% CPU
                  {r.memory && " · " + fmtNumber(num(r.memory), 1) + "% memory"}
                  {r.io_wait && " · " + fmtNumber(num(r.io_wait), 1) + "% I/O wait"}
                  <ClusterLink cluster={r.cluster_id!} candidates={aliases.get(r.workspace_id!) ?? []} />
                </div>
              ))}
            </details>
          )}
          {enabled("X2") && valid && (
            <SQLRule context={context} budget={params} preview={complete ? actual > params.threshold : undefined} />
          )}
        </>
      )}
    </>
  );
}

function Performance({ prefKey, context, link, aliases }: Props & { prefKey: string }) {
  const [metric, pick] = useState("trend.jobs");
  const [filter, search] = useState("");
  const [jobFilter, focusJob] = useState<{ workspace: string; job: string }>();
  const { sections, run, cancel, busy } = useReport(context);
  const section = sections[metric];
  const { from, until } = period(35);
  const { ids } = context.scope;
  const { items, excluded } = useMemo(
    () => cohorts(section?.rows ?? [], until, !!section?.truncated),
    [section, until],
  );
  const visible = items.filter(
    ({ latest: r }) =>
      (!jobFilter || (jobFilter.workspace === r.workspace_id && jobFilter.job === r.job_id)) &&
      [r.workspace_id, r.job_id, r.task, r.warehouse_id, r.fingerprint]
        .join(" ")
        .toLowerCase()
        .includes(filter.toLowerCase()),
  );
  const duration = (n?: number) => (n === undefined ? "—" : fmtSeconds(n / 1000));
  const size = (n?: number) => (n === undefined ? "—" : fmtBytes(n));
  return (
    <div className="card-body ops-stack">
      <p className="muted">
        Seven complete UTC days ending before {until} vs the prior 28 from {from}. A regression needs at least 5
        successes in each window and increases of both 30% and 30 seconds.
      </p>
      <div className="row">
        <select
          className="input"
          aria-label="Performance source"
          value={metric}
          onChange={(e) => {
            pick(e.target.value);
            focusJob(undefined);
          }}
        >
          <option value="trend.jobs">Jobs</option>
          <option value="trend.tasks">Tasks</option>
          <option value="trend.queries">Queries</option>
        </select>
        <button className="btn" disabled={busy} onClick={() => run(metric, { ids, from, until })}>
          Run performance SQL
        </button>
        {busy && (
          <button className="btn small" onClick={cancel}>
            Cancel
          </button>
        )}
        <Source result={section} />
        {jobFilter && (
          <button className="btn small" onClick={() => focusJob(undefined)}>
            Job {jobFilter.job} · clear filter ×
          </button>
        )}
      </div>
      {section?.rows && (
        <>
          <div className="row">
            <input
              className="input"
              aria-label="Filter cohorts"
              placeholder="Filter cohorts"
              value={filter}
              onChange={(e) => search(e.target.value)}
            />
            {visible.length} groups · {excluded} excluded for missing identifiers, timing or incomplete period
          </div>
          <p className="muted">
            Ranked by median increase. Expand a group for baseline → current details. Query text is hashed after basic
            literal normalization. Compute changes and retries may be unavailable.
          </p>
          {enabled("D2") && metric !== "trend.queries" && (
            <Deployments aliases={aliases} ids={ids} from={from} until={until} />
          )}
          <div className="data-scroll">
            {visible
              .slice(0, 200)
              .map(({ latest: r, before, current, change, key, workload, differentCompute, attempts }) => (
                <details key={key}>
                  <summary>
                    {r.workspace_id} ·{" "}
                    {r.job_id
                      ? "Job " + r.job_id + (r.task ? " / " + r.task : "")
                      : "Warehouse " + r.warehouse_id + " / " + r.fingerprint?.slice(0, 12)}
                    {" · "}
                    {change ? (
                      <strong className={change.flag ? "bad-text" : ""}>
                        {duration(change.before)} → {duration(change.now)} {change.delta >= 0 ? "+" : "−"}
                        {duration(Math.abs(change.delta))}
                        {change.percent !== undefined && " (" + fmtNumber(change.percent, 1) + "%)"}{" "}
                        {change.flag && "· Regression"}
                      </strong>
                    ) : (
                      "Insufficient history"
                    )}
                    {" · "}
                    {before.successes} → {current.successes} successes
                  </summary>
                  <div>
                    Failed {before.failures} → {current.failures} · Cancelled {before.cancellations} →{" "}
                    {current.cancellations} · Min {duration(before.shortest)} → {duration(current.shortest)} · Max{" "}
                    {duration(before.longest)} → {duration(current.longest)}
                  </div>
                  {r.job_id ? (
                    <>
                      <div>
                        Observed retries {before.retries} → {current.retries} · Setup {duration(before.setup)} →{" "}
                        {duration(current.setup)}
                        {" · "}Queue {duration(before.queued)} → {duration(current.queued)} · Execution{" "}
                        {duration(before.execution)} → {duration(current.execution)}
                        {differentCompute && " · Compute IDs changed"}
                      </div>
                      <div className="row">
                        {link(r.workspace_id!, r.job_id, from, until, r.run_id!)}
                        {metric === "trend.jobs" && (
                          <button
                            className="btn small"
                            onClick={() => {
                              focusJob({ workspace: r.workspace_id!, job: r.job_id! });
                              search("");
                              pick("trend.tasks");
                            }}
                          >
                            Compare tasks for this job
                          </button>
                        )}
                      </div>
                      <details>
                        <summary>
                          Recent attempts · {Math.min(25, attempts.length)} of {attempts.length}
                        </summary>
                        {attempts.slice(0, 25).map((a) => (
                          <div className="row" key={a.attempt_id + ":" + a.ended}>
                            {link(a.workspace_id!, a.job_id!, from, until, a.run_id!)} {a.outcome} ·{" "}
                            {duration(num(a.duration))} · {new Date(num(a.ended)).toLocaleString()}
                          </div>
                        ))}
                      </details>
                    </>
                  ) : (
                    <>
                      <div>
                        Compute wait {duration(before.compute)} → {duration(current.compute)} · Capacity wait{" "}
                        {duration(before.capacity)} → {duration(current.capacity)}
                      </div>
                      <div>
                        Execution {duration(before.execution)} → {duration(current.execution)} · Read{" "}
                        {size(before.read)} → {size(current.read)} {workload && " · Workload size changed"}
                      </div>
                      <details>
                        <summary>Query details · {attempts.length} statements</summary>
                        {attempts.slice(0, 50).map((a) => (
                          <div key={a.statement_id}>
                            {a.statement_id} · {new Date(num(a.ended)).toLocaleString()} · {a.outcome} ·{" "}
                            {duration(num(a.duration))}
                            {a.compute_wait && " · Compute wait " + duration(num(a.compute_wait))}
                            {a.capacity_wait && " · Capacity wait " + duration(num(a.capacity_wait))}
                            {a.execution && " · Execution " + duration(num(a.execution))}
                          </div>
                        ))}
                        {attempts.length > 50 && <span>Latest 50 shown.</span>}
                      </details>
                    </>
                  )}
                </details>
              ))}
            {visible.length > 200 && <span>Showing first 200 groups. Narrow the filter for more.</span>}
          </div>
          {metric === "trend.jobs" && (
            <Goals
              aliases={aliases}
              context={context}
              rows={section.rows}
              prefKey={prefKey}
              link={link}
              truncated={!!section.truncated}
            />
          )}
        </>
      )}
    </div>
  );
}

function Goals({
  rows,
  context,
  prefKey,
  link,
  truncated,
}: Props & { rows: Rec[]; prefKey: string; truncated: boolean }) {
  const [goal, set] = useState<Goal>(() =>
    stored(prefKey, {
      workspace: context.scope.ids[0],
      job: "",
      minutes: 60,
      deadline: "",
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      weekdays: false,
    }),
  );
  const [notice, show] = useState("");
  const update = (patch: Partial<Goal>) => {
    set({ ...goal, ...patch });
    show("");
  };
  let valid = true;
  try {
    new Intl.DateTimeFormat("en", { timeZone: goal.zone });
  } catch {
    valid = false;
  }
  const selected = rows.filter((r) => r.workspace_id === goal.workspace && r.job_id === goal.job);
  const checks = valid
    ? selected.map((r) => ({
        r,
        check: r.outcome === "SKIPPED" ? undefined : checkGoal(goal, num(r.started), num(r.ended)),
      }))
    : [];
  const misses = checks.filter(({ check }) => check?.missed);
  const { from, until } = period(35);
  return (
    <details>
      <summary>Duration and deadline targets</summary>
      <div className="row">
        <select
          aria-label="Target workspace"
          className="input"
          value={goal.workspace}
          onChange={(e) => update({ workspace: e.target.value })}
        >
          {context.scope.ids.map((id) => (
            <option key={id}>{id}</option>
          ))}
        </select>
        <label>
          Job ID <input className="input" value={goal.job} onChange={(e) => update({ job: e.target.value })} />
        </label>
        <label>
          Time zone <input className="input" value={goal.zone} onChange={(e) => update({ zone: e.target.value })} />
        </label>
        <label>
          <input type="checkbox" checked={goal.weekdays} onChange={(e) => update({ weekdays: e.target.checked })} />{" "}
          Weekdays only
        </label>
        <label>
          Due on start day{" "}
          <input
            className="input"
            type="time"
            value={goal.deadline}
            onChange={(e) => update({ deadline: e.target.value })}
          />
        </label>
        {!goal.deadline && (
          <label>
            Max minutes{" "}
            <input
              className="input"
              type="number"
              min={1}
              value={goal.minutes}
              onChange={(e) => update({ minutes: Number(e.target.value) })}
            />
          </label>
        )}
        <button
          className="btn small"
          disabled={!valid || !goal.job || (!goal.deadline && goal.minutes <= 0)}
          onClick={() => {
            localStorage.setItem(prefKey, JSON.stringify(goal));
            show("Saved locally.");
          }}
        >
          Save target
        </button>
        {notice}
      </div>
      {valid ? (
        <div>
          {misses.length} misses · {checks.length} observed attempts · {checks.filter((x) => !x.check).length} excluded
          {misses.slice(0, 25).map(({ r, check }) => (
            <div key={r.run_id + ":" + r.ended} className="row">
              {link(goal.workspace, goal.job, from, until, r.run_id!)} Expected {check!.expected} · Ended{" "}
              {new Date(num(r.ended)).toLocaleString(undefined, { timeZone: goal.zone })}
            </div>
          ))}
          {enabled("X2") && goal.job && (goal.deadline || goal.minutes > 0) && (
            <SQLRule
              context={context}
              goal={goal}
              preview={truncated || !checks.some((x) => x.check) ? undefined : !!misses.length}
            />
          )}
        </div>
      ) : (
        <span className="bad-text">Enter a valid IANA time zone.</span>
      )}
    </details>
  );
}

function ClusterLink({ cluster, candidates }: { cluster: string; candidates: Alias[] }) {
  const [error, setError] = useState("");
  const [profile, pick] = useState("");
  const alias = candidates.length === 1 ? candidates[0] : candidates.find((a) => a.profile === profile);
  if (!candidates.length) return <span>Report only · {cluster}</span>;
  const open = async () => {
    if (!alias?.host) return;
    try {
      const url = new URL(alias.host);
      if (url.protocol !== "https:" || !/^[\w-]+$/.test(cluster)) throw Error();
      await WorkspaceService.VerifyResource(alias.profile, alias.user, alias.workspaceId, "insights");
      openExternal(url.origin + "/compute/clusters/" + encodeURIComponent(cluster));
    } catch {
      setError("Could not verify this link. Recheck workspace access.");
    }
  };
  return (
    <>
      {candidates.length > 1 && (
        <select className="input" aria-label="Cluster profile" value={profile} onChange={(e) => pick(e.target.value)}>
          <option value="">Choose profile</option>
          {candidates.map((a) => (
            <option key={a.profile} value={a.profile}>
              {a.profile} · {a.user}
            </option>
          ))}
        </select>
      )}
      <button className="btn small" disabled={!alias} onClick={open}>
        Open cluster {cluster} ↗
      </button>
      {error && <span role="alert">{error}</span>}
    </>
  );
}

function Deployments({
  aliases,
  ids,
  from,
  until,
}: {
  aliases: Map<string, Alias[]>;
  ids: string[];
  from: string;
  until: string;
}) {
  const [profile, pick] = useState("");
  const [rows, set] = useState<DeploymentContext[]>([]);
  const [status, show] = useState("");
  const candidates = ids.flatMap((id) => aliases.get(id) ?? []);
  const target = candidates.find((a) => a.profile === profile);
  useEffect(() => {
    set([]);
    show("");
    if (!target) return;
    show("Verifying identity…");
    const request = ProjectService.RecentDeployments(target);
    let current = true;
    request
      .then((history) => {
        if (!current) return;
        const selected = history?.filter((e) => e.at >= Date.parse(from) && e.at < Date.parse(until)) ?? [];
        set(selected);
        show(selected.length ? "" : "No matching local deployments in this period.");
      })
      .catch(() => {
        if (current) show("Local deployment history unavailable.");
      });
    return () => {
      current = false;
      void request.cancel();
    };
  }, [target?.profile, target?.user, target?.workspaceId, from, until]);
  if (!candidates.length) return null;
  return (
    <details>
      <summary>Compare with local deployments</summary>
      <p className="muted">
        Successful deployments for the same workspace and actor. External history may be missing. Timing alone cannot
        establish a cause.
      </p>
      <select
        className="input"
        aria-label="Deployment history profile"
        value={target?.profile ?? ""}
        onChange={(e) => pick(e.target.value)}
      >
        <option value="">Choose profile to verify</option>
        {candidates.map((a) => (
          <option key={a.profile} value={a.profile}>
            {a.workspaceId} · {a.profile} · {a.user}
          </option>
        ))}
      </select>
      <span role="status">{status}</span>
      {target &&
        rows.map((e, i) => (
          <div key={i}>
            {new Date(e.at).toLocaleString()} · {e.project} · {e.stage}
          </div>
        ))}
    </details>
  );
}
