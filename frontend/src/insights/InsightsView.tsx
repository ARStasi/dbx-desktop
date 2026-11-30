import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { InsightsService, SQLService, type InsightResult, type Warehouse, type Workspace } from "../../bindings/dbx-desktop";
import type { CapabilityState } from "../access/useCapabilities";
import { errorText, stateLabel } from "../lib";
import { toCSV } from "../sql/csv";
import {
  fmtBytes,
  fmtCompact,
  fmtNumber,
  fmtSeconds,
  fmtTime,
  fmtUSD,
  isoDay,
  num,
  productLabel,
  records,
  sqlPreview,
  stackDaily,
  type Rec,
} from "./model";
import { StackedBars } from "./StackedBars";

type SectionID = "cost" | "queries" | "jobs" | "audit";

const SECTIONS: { id: SectionID; feature: string; label: string; reports: string[] }[] = [
  { id: "cost", feature: "insights.cost", label: "Cost", reports: ["cost.daily", "cost.top"] },
  { id: "queries", feature: "insights.queries", label: "Query performance", reports: ["queries.summary", "queries.slowest", "queries.failed"] },
  { id: "jobs", feature: "insights.jobs", label: "Job reliability", reports: ["jobs.reliability"] },
  { id: "audit", feature: "insights.audit", label: "Audit", reports: ["audit.permissions", "audit.denied"] },
];

type Params = { days: number; allWorkspaces: boolean; mine: boolean };
type Report = { loading: boolean; data?: InsightResult; error?: string };

// Results survive switching views and sections, so reopening is instant.
// System table queries cost warehouse time; Refresh reruns them.
const cache = new Map<string, InsightResult>();
const key = (profile: string, p: Params, id: string) => `${profile}|${p.days}|${p.allWorkspaces}|${p.mine}|${id}`;

function readPref(name: string): string {
  try {
    return localStorage.getItem(name) ?? "";
  } catch {
    return "";
  }
}

function writePref(name: string, value: string) {
  try {
    localStorage.setItem(name, value);
  } catch {
    // Preferences are a convenience.
  }
}

export function InsightsView(props: {
  workspace: Workspace;
  capabilities: CapabilityState;
  visible: boolean;
  onOpenInSQL: (sql: string) => void;
}) {
  const profile = props.workspace.profile.name;
  const { caps, has, reload } = props.capabilities;
  const sections = SECTIONS.filter((s) => has(s.feature, true));
  const [section, setSection] = useState<SectionID>((readPref(`insights.section.${profile}`) as SectionID) || "cost");
  const current = sections.find((s) => s.id === section) ?? sections[0];

  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseId, setWarehouseId] = useState("");
  const [warehouseError, setWarehouseError] = useState("");
  const [params, setParams] = useState<Params>({ days: 30, allWorkspaces: false, mine: false });
  const [reports, setReports] = useState<Record<string, Report>>({});
  const running = useRef<Set<string>>(new Set());
  // Cache keys with a run in flight, so a re-render never starts a duplicate.
  const pending = useRef<Set<string>>(new Set());
  const latest = useRef<Record<string, string>>({});

  const canScope = !!caps?.workspaceId;
  const effective: Params = { ...params, allWorkspaces: params.allWorkspaces || !canScope };

  useEffect(() => {
    (async () => {
      try {
        const list = (await SQLService.ListWarehouses(profile)) ?? [];
        setWarehouses(list);
        const saved = readPref(`insights.warehouse.${profile}`);
        const pick = list.find((w) => w.id === saved) ?? list.find((w) => w.state === "RUNNING") ?? list[0];
        setWarehouseId(pick?.id ?? "");
        setWarehouseError(list.length ? "" : "You cannot see any SQL warehouses.");
      } catch (e) {
        setWarehouseError(errorText(e));
      }
    })();
  }, [profile]);

  const run = useCallback(
    async (ids: string[], force: boolean) => {
      if (!warehouseId) return;
      for (const id of ids) {
        const k = key(profile, effective, id);
        latest.current[id] = k;
        const hit = cache.get(k);
        if (hit && !force) {
          setReports((r) => ({ ...r, [id]: { loading: false, data: hit } }));
          continue;
        }
        if (pending.current.has(k)) continue;
        pending.current.add(k);
        const runID = crypto.randomUUID();
        running.current.add(runID);
        setReports((r) => ({ ...r, [id]: { loading: true, data: r[id]?.data } }));
        InsightsService.RunInsight(profile, id, warehouseId, effective, runID)
          .then((res) => {
            if (res.result.status === "SUCCEEDED") cache.set(k, res);
            // Ignore a result for parameters the user has since changed.
            if (latest.current[id] !== k) return;
            setReports((r) => ({ ...r, [id]: { loading: false, data: res } }));
            if (res.accessChanged) reload();
          })
          .catch((e) => latest.current[id] === k && setReports((r) => ({ ...r, [id]: { loading: false, error: errorText(e) } })))
          .finally(() => {
            running.current.delete(runID);
            pending.current.delete(k);
          });
      }
    },
    // effective is derived from params and canScope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profile, warehouseId, params.days, params.allWorkspaces, params.mine, canScope, reload],
  );

  // Stop reports that are no longer wanted when the parameters change or the view closes.
  useEffect(() => {
    const set = running.current;
    return () => {
      set.forEach((id) => InsightsService.CancelInsight(id));
      set.clear();
    };
  }, [profile, warehouseId, params.days, params.allWorkspaces, params.mine]);

  useEffect(() => {
    if (props.visible && current) run(current.reports, false);
  }, [props.visible, current?.id, run]);

  const choose = (id: SectionID) => {
    setSection(id);
    writePref(`insights.section.${profile}`, id);
  };

  const openSQL = async (id: string) => {
    const sql = reports[id]?.data?.sql || (await InsightsService.InsightSQL(profile, id, effective).catch(() => ""));
    if (sql) props.onOpenInSQL(sql);
  };

  const exportCSV = async (id: string, name: string) => {
    const res = reports[id]?.data?.result;
    if (!res) return;
    await SQLService.SaveTextFile(`${name}.csv`, toCSV(res.columns ?? [], res.rows ?? [])).catch(() => undefined);
  };

  if (!current) {
    return (
      <div className="page">
        <div className="empty">Insights are not available with your current access.</div>
      </div>
    );
  }

  const busy = current.reports.some((id) => reports[id]?.loading);
  const report = (id: string) => reports[id] ?? { loading: !!warehouseId };
  const card = (id: string, title: string, sub: string, body: (rows: Rec[]) => ReactNode, file: string) => (
    <ReportCard
      title={title}
      sub={sub}
      report={report(id)}
      onOpenSQL={() => openSQL(id)}
      onExport={() => exportCSV(id, file)}
      body={body}
    />
  );
  const limitation = caps?.features?.find((f) => f.id === current.feature && f.available)?.reason;

  return (
    <div className="insights">
      <div className="toolbar insights-bar">
        <div className="seg" role="tablist" aria-label="Insights sections">
          {sections.map((s) => (
            <button key={s.id} role="tab" aria-selected={s.id === current.id} onClick={() => choose(s.id)}>
              {s.label}
            </button>
          ))}
        </div>
        <div className="toolbar-gap" />
        <select
          className="input select"
          aria-label="Time range"
          value={params.days}
          onChange={(e) => setParams((p) => ({ ...p, days: Number(e.target.value) }))}
        >
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
        </select>
        <select
          className="input select"
          aria-label="Scope"
          value={effective.allWorkspaces ? "all" : "this"}
          disabled={!canScope}
          title={canScope ? undefined : "The workspace ID is unknown, so all readable workspaces are shown."}
          onChange={(e) => setParams((p) => ({ ...p, allWorkspaces: e.target.value === "all" }))}
        >
          <option value="this">This workspace</option>
          <option value="all">All workspaces</option>
        </select>
        <label className="check inline">
          <input type="checkbox" checked={params.mine} onChange={(e) => setParams((p) => ({ ...p, mine: e.target.checked }))} />
          Only mine
        </label>
        <select
          className="input select"
          aria-label="Warehouse"
          value={warehouseId}
          onChange={(e) => {
            setWarehouseId(e.target.value);
            writePref(`insights.warehouse.${profile}`, e.target.value);
          }}
        >
          {warehouses.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name} ({stateLabel(w.state)})
            </option>
          ))}
        </select>
        <button className="btn small" onClick={() => run(current.reports, true)} disabled={busy || !warehouseId}>
          {busy ? "Running…" : "Refresh"}
        </button>
      </div>

      <div className="content insights-body">
        <div className="page wide">
          {warehouseError && <div className="notice error">{warehouseError}</div>}
          {limitation && <div className="notice">{limitation}</div>}
          {warehouses.find((w) => w.id === warehouseId && w.state !== "RUNNING") && (
            <div className="muted small-note">The warehouse is stopped. Running a report starts it, which can take a minute.</div>
          )}

          {current.id === "cost" && (
            <CostSection
              days={params.days}
              mine={params.mine}
              daily={report("cost.daily")}
              warehouseNames={Object.fromEntries(warehouses.map((w) => [w.id, w.name]))}
              card={card}
            />
          )}

          {current.id === "queries" && (
            <>
              <QueriesSummary report={report("queries.summary")} />
              {card(
                "queries.slowest",
                "Slowest statements",
                "Finished or failed statements by total time, including time queued for compute.",
                (rows) => (
                  <DataTable
                    rows={rows}
                    cols={[
                      { label: "Started", render: (r) => fmtTime(r.start_time) },
                      { label: "Statement", grow: true, render: (r) => <span className="mono" title={r.statement_text ?? ""}>{sqlPreview(r.statement_text, 60)}</span> },
                      { label: "User", render: (r) => r.executed_by },
                      { label: "Duration", num: true, render: (r) => fmtSeconds(num(r.duration_s)) },
                      { label: "Queued", num: true, render: (r) => fmtSeconds(num(r.queued_s)) },
                      { label: "Read", num: true, render: (r) => fmtBytes(num(r.read_bytes)) },
                    ]}
                    action={(r) => r.statement_text ? { label: "Open in SQL", run: () => props.onOpenInSQL(r.statement_text ?? "") } : null}
                  />
                ),
                "slowest-statements",
              )}
              {card(
                "queries.failed",
                "Failed statements",
                "Most recent first.",
                (rows) => (
                  <DataTable
                    rows={rows}
                    cols={[
                      { label: "When", render: (r) => fmtTime(r.start_time) },
                      { label: "Statement", grow: true, render: (r) => <span className="mono" title={r.statement_text ?? ""}>{sqlPreview(r.statement_text, 50)}</span> },
                      { label: "Error", grow: true, render: (r) => <span title={r.error_message ?? ""}>{sqlPreview(r.error_message, 70)}</span> },
                      { label: "User", render: (r) => r.executed_by },
                    ]}
                    action={(r) => r.statement_text ? { label: "Open in SQL", run: () => props.onOpenInSQL(r.statement_text ?? "") } : null}
                  />
                ),
                "failed-statements",
              )}
            </>
          )}

          {current.id === "jobs" &&
            card(
              "jobs.reliability",
              "Job reliability",
              "Runs, failures and duration per job. Runs still in progress are not counted as failures.",
              (rows) => (
                <>
                  <JobTiles rows={rows} />
                  <DataTable
                    rows={rows}
                    cols={[
                      { label: "Job", grow: true, render: (r) => r.name || <span className="mono">{r.job_id}</span> },
                      { label: "Runs", num: true, render: (r) => fmtNumber(num(r.runs)) },
                      { label: "Failures", num: true, render: (r) => (num(r.failures) ? <span className="bad-text">{r.failures}</span> : "0") },
                      { label: "Failure rate", num: true, render: (r) => (r.failure_pct === null ? "–" : `${r.failure_pct}%`) },
                      { label: "Avg", num: true, render: (r) => fmtSeconds(num(r.avg_minutes) * 60) },
                      { label: "Longest", num: true, render: (r) => fmtSeconds(num(r.max_minutes) * 60) },
                      { label: "Last run", render: (r) => fmtTime(r.last_run) },
                      { label: "Last failure", render: (r) => (r.last_failure_code ? stateLabel(r.last_failure_code) : "") },
                    ]}
                  />
                </>
              ),
              "job-reliability",
            )}

          {current.id === "audit" && (
            <>
              {card(
                "audit.permissions",
                "Permission and access changes",
                "Grants, ACL and group membership changes, newest first.",
                (rows) => (
                  <DataTable
                    rows={rows}
                    cols={[
                      { label: "When", render: (r) => fmtTime(r.event_time) },
                      { label: "Who", render: (r) => r.actor },
                      { label: "Action", render: (r) => <span title={r.details ?? ""}>{r.action_name}</span> },
                      { label: "Service", render: (r) => r.service_name },
                      { label: "Target", grow: true, render: (r) => <span className="mono">{r.target}</span> },
                      { label: "Result", num: true, render: (r) => (r.status === "200" ? "OK" : <span className="bad-text">{r.status}</span>) },
                    ]}
                  />
                ),
                "permission-changes",
              )}
              {card(
                "audit.denied",
                "Denied requests",
                "Requests refused with 401 or 403, grouped by who and what.",
                (rows) => (
                  <DataTable
                    rows={rows}
                    cols={[
                      { label: "Who", render: (r) => r.actor },
                      { label: "Action", render: (r) => <span title={r.error_message ?? ""}>{r.action_name}</span> },
                      { label: "Service", render: (r) => r.service_name },
                      { label: "Target", grow: true, render: (r) => <span className="mono">{r.target}</span> },
                      { label: "Attempts", num: true, render: (r) => fmtNumber(num(r.attempts)) },
                      { label: "Last", render: (r) => fmtTime(r.last_attempt) },
                    ]}
                  />
                ),
                "denied-requests",
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ReportCard(props: {
  title: string;
  sub: string;
  report: Report;
  onOpenSQL: () => void;
  onExport: () => void;
  body: (rows: Rec[]) => ReactNode;
}) {
  const { report } = props;
  const res = report.data?.result;
  const rows = useMemo(() => records(res), [res]);
  const failed = report.error || (res && res.status !== "SUCCEEDED" ? res.error || stateLabel(res.status) : "");
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>{props.title}</h2>
          <div className="muted card-sub">{props.sub}</div>
        </div>
        <div className="row">
          {report.loading && <span className="spinner" aria-label="Running" />}
          <button className="btn small" onClick={props.onExport} disabled={!res || res.status !== "SUCCEEDED"}>
            Export CSV
          </button>
          <button className="btn small" onClick={props.onOpenSQL} title="Open this report's SQL in a scratchpad tab to change and keep it">
            Open in SQL
          </button>
        </div>
      </div>
      {failed && !report.loading ? (
        <div className="empty inline-error">{failed}</div>
      ) : !res ? (
        <div className="empty">{report.loading ? "Running on the warehouse…" : "Choose a warehouse to run this report."}</div>
      ) : rows.length === 0 ? (
        <div className="empty">Nothing in this period.</div>
      ) : (
        props.body(rows)
      )}
    </section>
  );
}

type Col = { label: string; render: (r: Rec) => ReactNode; num?: boolean; grow?: boolean };

function DataTable(props: { rows: Rec[]; cols: Col[]; action?: (r: Rec) => { label: string; run: () => void } | null }) {
  return (
    <div className="data-scroll">
      <table className="data-table">
        <thead>
          <tr>
            {props.cols.map((c) => (
              <th key={c.label} className={c.num ? "num" : c.grow ? "grow" : undefined}>
                {c.label}
              </th>
            ))}
            {props.action && <th aria-label="Actions" />}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((r, i) => {
            const a = props.action?.(r);
            return (
              <tr key={i}>
                {props.cols.map((c) => (
                  <td key={c.label} className={c.num ? "num" : c.grow ? "grow" : undefined}>
                    {c.render(r)}
                  </td>
                ))}
                {props.action && <td className="act">{a && <button className="btn small" onClick={a.run}>{a.label}</button>}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Tiles(props: { items: { label: string; value: string; sub?: string }[] }) {
  return (
    <div className="tiles">
      {props.items.map((t) => (
        <div key={t.label} className="tile">
          <div className="tile-label">{t.label}</div>
          <div className="tile-value">{t.value}</div>
          {t.sub && <div className="tile-sub">{t.sub}</div>}
        </div>
      ))}
    </div>
  );
}

function CostSection(props: {
  days: number;
  mine: boolean;
  daily: Report;
  warehouseNames: Record<string, string>;
  card: (id: string, title: string, sub: string, body: (rows: Rec[]) => ReactNode, file: string) => ReactNode;
}) {
  const res = props.daily.data?.result;
  const rows = useMemo(() => records(res), [res]);
  const priced = (res?.columns ?? []).some((c) => c.name === "list_cost_usd");
  const measure = priced ? "list_cost_usd" : "dbus";
  const fmt = priced ? fmtUSD : (n: number) => `${fmtNumber(n, n < 100 ? 1 : 0)} DBU`;
  const today = Date.now();
  const stack = useMemo(
    () => stackDaily(rows, measure, isoDay(today - props.days * 86_400_000), isoDay(today)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, measure, props.days],
  );
  const topIdx = stack.series.length ? 0 : -1;
  const topTotal = topIdx < 0 ? 0 : stack.values.reduce((a, v) => a + v[0], 0);

  return (
    <>
      {res?.status === "SUCCEEDED" && rows.length > 0 && (
        <Tiles
          items={[
            { label: priced ? "List-price cost" : "Usage", value: fmt(stack.grand), sub: `Last ${props.days} days` },
            { label: "Daily average", value: fmt(stack.grand / Math.max(1, stack.days.length)) },
            {
              label: "Largest product",
              value: topIdx < 0 ? "–" : productLabel(stack.series[0]),
              sub: stack.grand ? `${Math.round((topTotal / stack.grand) * 100)}% of total` : undefined,
            },
          ]}
        />
      )}
      {props.card(
        "cost.daily",
        priced ? "Daily cost by product" : "Daily usage by product",
        (priced ? "Estimated at list price in USD; your negotiated rates may differ. " : "") +
          (props.mine ? "Only usage that ran as you. " : "") +
          "Billing data can lag by a few hours.",
        () => (
          <StackedBars
            stack={stack}
            label={productLabel}
            format={fmt}
            formatAxis={priced ? (n) => "$" + fmtCompact(n) : fmtCompact}
            title={priced ? "Daily cost by product" : "Daily DBUs by product"}
          />
        ),
        "daily-usage",
      )}
      {props.card(
        "cost.top",
        "Top resources",
        "The jobs, warehouses, pipelines and other resources that used the most.",
        (rows) => (
          <DataTable
            rows={rows}
            cols={[
              { label: "Kind", render: (r) => productLabel(r.kind ?? "") },
              {
                label: "Name",
                grow: true,
                render: (r) =>
                  r.name ||
                  (r.kind === "SQL warehouse" && props.warehouseNames[r.resource_id ?? ""]) || <span className="mono">{r.resource_id}</span>,
              },
              { label: "DBUs", num: true, render: (r) => fmtNumber(num(r.dbus), 1) },
              ...(rows.some((r) => "list_cost_usd" in r)
                ? [{ label: "List cost", num: true, render: (r: Rec) => fmtUSD(num(r.list_cost_usd)) }]
                : []),
            ]}
          />
        ),
        "top-resources",
      )}
    </>
  );
}

function QueriesSummary(props: { report: Report }) {
  const r = records(props.report.data?.result)[0];
  if (!r) return null;
  const total = num(r.statements);
  return (
    <Tiles
      items={[
        { label: "Statements", value: fmtNumber(total), sub: `${fmtNumber(num(r.users))} ${num(r.users) === 1 ? "user" : "users"}` },
        { label: "Failed", value: fmtNumber(num(r.failed)), sub: total ? `${((num(r.failed) / total) * 100).toFixed(1)}%` : undefined },
        { label: "Median duration", value: fmtSeconds(num(r.p50_seconds)), sub: `95th percentile ${fmtSeconds(num(r.p95_seconds))}` },
        { label: "Data read", value: `${fmtNumber(num(r.read_gib), 1)} GiB` },
      ]}
    />
  );
}

function JobTiles(props: { rows: Rec[] }) {
  const runs = props.rows.reduce((a, r) => a + num(r.runs), 0);
  const failures = props.rows.reduce((a, r) => a + num(r.failures), 0);
  const failing = props.rows.filter((r) => num(r.failures) > 0).length;
  return (
    <div className="card-body">
      <Tiles
        items={[
          { label: "Jobs that ran", value: fmtNumber(props.rows.length) },
          { label: "Runs", value: fmtNumber(runs) },
          { label: "Jobs with failures", value: fmtNumber(failing), sub: runs ? `${((failures / runs) * 100).toFixed(1)}% of runs failed` : undefined },
        ]}
      />
    </div>
  );
}
