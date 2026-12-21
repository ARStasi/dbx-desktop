import { memo, useEffect, useRef, useState } from "react";
import { InsightsService, type OperationsIdentity, type Warehouse, type Workspace } from "../../bindings/dbx-desktop";
import { loadCapabilities, useAllCapabilities } from "../access/useCapabilities";
import { fmtNumber, fmtSeconds, isoDay, type Rec } from "../insights/model";
import { errorText, stateLabel } from "../lib";
import { enabled } from "../shared/features";
import type { ResourceRef } from "../shared/resource";
import { labels, regionHealth } from "../status/health";
import { useCloudStatus, type CloudStatusState } from "../status/useCloudStatus";
import { connectWorkspace, useConnections } from "../workspaces/connectionStore";
import {
  coverage,
  DAY,
  groupAliases,
  healthRow,
  metrics,
  period,
  ranked,
  reportSummary,
  selectedIDs,
  sources,
  type Alias,
  type Rank,
} from "./model";
import { useReport, type Context, type Scope } from "./useReport";
import { publishSummary } from "./summary";
import { Trends } from "./TrendPanels";
import { Watches } from "./Watches";
import "./operations.css";

type Props = {
  workspaces: Workspace[];
  visible: boolean;
  onOpen: (ref: ResourceRef) => void;
  cloudStatus?: CloudStatusState;
};
type Targets = { aliases: Map<string, Alias[]>; onOpen: Props["onOpen"] };
const stamp = (ms?: number) => (ms ? new Date(ms).toLocaleString() : "Unknown");
const label = (id: string, aliases: Alias[]) => (aliases.length ? aliases.map((a) => a.profile).join(", ") : id);
const idPattern = /^[1-9]\d{0,18}$/;
const dates = (s: Scope) => `${s.from} – ${isoDay(Date.parse(s.until) - DAY)} UTC`;

export const Operations = memo(function Operations(props: Props) {
  const storeCloud = useCloudStatus();
  const cloudStatus = props.cloudStatus ?? storeCloud;
  const caps = useAllCapabilities();
  const connections = useConnections();
  const [profile, pick] = useState("");
  const eligible = props.workspaces.filter(
    (w) => !w.profile.isAccount && !w.meta.hidden && !w.meta.visibility?.hiddenViews?.includes("insights"),
  );
  const aliases: Alias[] = [];
  for (const ws of eligible) {
    const profile = ws.profile.name;
    const c = caps[profile]?.caps;
    const conn = connections[profile];
    if (
      !c ||
      c.authError ||
      caps[profile]?.error ||
      conn?.status !== "connected" ||
      !c.user ||
      conn.user !== c.user ||
      c.profile !== profile ||
      !idPattern.test(c.workspaceId)
    )
      continue;
    aliases.push({
      profile,
      user: c.user,
      workspaceId: c.workspaceId,
      group: ws.meta.group ?? "",
      tags: ws.meta.tags ?? [],
      host: ws.profile.host,
      cloud: ws.meta.attributes?.cloud?.toLowerCase(),
      region: ws.meta.attributes?.region,
      canOpen: enabled("D1") && !ws.meta.visibility?.hiddenViews?.includes("jobs"),
    });
  }
  const who = aliases.find((a) => a.profile === profile);
  const gap = eligible.filter((w) => !aliases.some((a) => a.profile === w.profile.name));
  const verify = async (name: string) => {
    const conn = await connectWorkspace(name);
    if (conn.status === "connected") await loadCapabilities(name, caps[name]?.loadedEpoch ?? 0, true);
  };
  const account = eligible.find((w) => w.profile.name === profile)?.profile.accountId;
  const targets = aliases.filter((a) => {
    const other = eligible.find((w) => w.profile.name === a.profile)?.profile.accountId;
    return !account || !other || account === other;
  });
  return (
    <div className="page wide ops">
      <div className="page-head">
        <div>
          <h1>Operations</h1>
          <p className="muted">Compare system tables from one reporting identity.</p>
        </div>
        <label className="field">
          Reporting profile
          <select className="input" value={who?.profile ?? ""} onChange={(e) => pick(e.target.value)}>
            <option value="">Choose a connected profile</option>
            {aliases.map((a) => (
              <option key={a.profile} value={a.profile}>
                {a.profile} · {a.user} · {a.workspaceId}
              </option>
            ))}
          </select>
        </label>
      </div>
      {enabled("X2") && <Watches aliases={aliases} cloud={cloudStatus} onOpen={props.onOpen} />}
      {gap.length > 0 && (
        <details className="card card-body" open={!aliases.length || undefined}>
          <summary>{gap.length} unverified or offline profiles</summary>
          {gap.map(({ profile: { name } }) => (
            <div className="row" key={name}>
              <strong>{name}</strong>
              <span className="muted">
                {connections[name]?.error ||
                  caps[name]?.caps?.authError ||
                  (connections[name]?.status === "connected" ? "Workspace ID unavailable" : "Offline")}
              </span>
              <button
                className="btn small"
                disabled={connections[name]?.status === "connecting" || caps[name]?.loading}
                onClick={() => verify(name)}
              >
                {connections[name]?.status === "connected" ? "Verify identity" : "Connect and verify"}
              </button>
            </div>
          ))}
        </details>
      )}
      {who ? (
        <Selection
          key={JSON.stringify([
            who.profile,
            who.user,
            who.workspaceId,
            caps[profile]?.caps?.systemTables?.map((t) => t.access),
          ])}
          {...props}
          cloudStatus={cloudStatus}
          who={who}
          targets={targets}
        />
      ) : (
        <div className="card card-body muted">
          Choose a profile to load its warehouses. You decide which workspaces to include before running any SQL.
        </div>
      )}
    </div>
  );
});

type Observation = { rows?: Warehouse[]; error?: string; at?: number; loading?: boolean };
function useWarehouses(who: OperationsIdentity) {
  const [snapshot, set] = useState<Observation>({});
  const [refresh, bump] = useState(0);
  const { profile, user, workspaceId } = who;
  useEffect(() => {
    let active = true;
    const query = InsightsService.OperationsWarehouses({ profile, user, workspaceId });
    set({ loading: true });
    query
      .then((rows) => {
        if (active) set({ rows: rows ?? [], at: Date.now() });
      })
      .catch((e) => {
        if (active) set({ error: errorText(e), at: Date.now() });
      });
    return () => {
      active = false;
      void query.cancel();
    };
  }, [profile, user, workspaceId, refresh]);
  return { ...snapshot, refresh: () => bump((n) => n + 1) };
}

function Selection({ who, targets, onOpen, cloudStatus, visible }: Props & { who: Alias; targets: Alias[] }) {
  const list = useWarehouses(who);
  const [warehouse, choose] = useState("");
  const [days, setDays] = useState(7);
  const [today, setToday] = useState(() => Math.floor(Date.now() / DAY));
  useEffect(() => {
    if (!visible) return;
    const rollover = () => setToday(Math.floor(Date.now() / DAY));
    rollover();
    const timeout = window.setTimeout(rollover, Math.max(0, (today + 1) * DAY - Date.now() + 100));
    window.addEventListener("focus", rollover);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener("focus", rollover);
    };
  }, [today, visible]);
  // Invalidate old windows on wake without issuing new SQL.
  const range = period(days, today * DAY);
  const [ids, select] = useState<string[]>([who.workspaceId]);
  const [extra, add] = useState<string[]>([]);
  const [input, edit] = useState("");
  const aliases = groupAliases(targets, extra);
  const groups = new Set(targets.map((a) => a.group).filter(Boolean));
  const tags = new Set(targets.flatMap((a) => a.tags));
  const selected = list.rows?.find((w) => w.id === warehouse && w.state === "RUNNING");
  const scope = { ids, ...range };
  const context = { who, warehouse, scope };
  const missing = ids.filter((id) => !aliases.has(id));
  return (
    <>
      <section className="card">
        <div className="card-head">
          <h2>Reporting scope</h2>
          <div className="row">
            <select
              aria-label="Choose workspaces by group or tag"
              value=""
              className="input"
              onChange={(e) => select(selectedIDs(aliases, e.target.value))}
            >
              <option value="">Choose by group or tag</option>
              {[...groups].map((name) => (
                <option key={name} value={"group:" + name}>
                  Group · {name}
                </option>
              ))}
              {[...tags].map((name) => (
                <option key={name} value={"tag:" + name}>
                  Tag · {name}
                </option>
              ))}
            </select>
            <button className="btn small" onClick={() => select([])}>
              Clear
            </button>
          </div>
        </div>
        <div className="card-body ops-stack">
          <div className="ops-targets">
            {[...aliases].map(([id, names]) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={ids.includes(id)}
                  onChange={(e) => select(e.target.checked ? [...ids, id] : ids.filter((i) => i !== id))}
                />
                <span>
                  {names.length ? label(id, names) : "Report only"}
                  <small>{id}</small>
                </span>
              </label>
            ))}
          </div>
          {missing.length > 0 && (
            <div className="notice">
              Lost verified profiles for {missing.join(", ")}. Reconnect or clear the selection.
            </div>
          )}
          <details>
            <summary>Include an ID without a local profile</summary>
            <div className="row">
              <input
                className="input"
                aria-label="Report-only workspace ID"
                placeholder="Workspace ID"
                value={input}
                onChange={(e) => edit(e.target.value.trim())}
              />
              <button
                className="btn small"
                disabled={!idPattern.test(input) || aliases.has(input)}
                onClick={() => {
                  add([...extra, input]);
                  select([...new Set([...ids, input])]);
                  edit("");
                }}
              >
                Add report-only ID
              </button>
              <span className="muted">Unverified until a source returns data. No local connection.</span>
            </div>
          </details>
          <div className="row">
            <select
              className="input"
              aria-label="Reporting warehouse"
              value={warehouse}
              onChange={(e) => choose(e.target.value)}
            >
              <option value="">Choose a running warehouse</option>
              {list.rows?.map((w) => (
                <option key={w.id} value={w.id} disabled={w.state !== "RUNNING"}>
                  {w.name} · {stateLabel(w.state)}
                </option>
              ))}
            </select>
            <button className="btn small" disabled={list.loading} onClick={list.refresh}>
              {list.loading ? "Checking…" : "Reload warehouses"}
            </button>
            <select
              className="input"
              aria-label="Complete UTC days"
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
            >
              {[1, 7, 30, 90].map((d) => (
                <option key={d} value={d}>
                  Last {d} complete UTC {d === 1 ? "day" : "days"}
                </option>
              ))}
            </select>
            <span className="muted">{dates(scope)}</span>
          </div>
          {list.error && <div className="notice error">{list.error}</div>}
          {list.rows && !list.rows.some((w) => w.state === "RUNNING") && (
            <div className="muted">No running warehouse is visible. Start one in SQL if permitted, then reload.</div>
          )}
          {(ids.length > 100 || ids.length === 0) && (
            <span className="muted">Select between 1 and 100 workspaces.</span>
          )}
        </div>
      </section>
      {!missing.length && ids.length > 0 && ids.length <= 100 && (
        <>
          {selected && (
            <Reports
              key={JSON.stringify([warehouse, scope])}
              context={context}
              warehouseName={selected.name}
              aliases={aliases}
              onOpen={onOpen}
            />
          )}
          {selected && (enabled("O2") || enabled("O3")) && (
            <Trends
              key={JSON.stringify([warehouse, ids, today])}
              context={context}
              aliases={aliases}
              link={(id, job, from, until, run) => (
                <RunLink
                  id={id}
                  job={job}
                  run={run}
                  aliases={aliases}
                  onOpen={onOpen}
                  scope={{ ids: [id], from, until }}
                />
              )}
            />
          )}
          <Live ids={ids} aliases={aliases} who={who} cloud={cloudStatus} reporting={list} />
        </>
      )}
    </>
  );
}

function RunLink({
  id,
  aliases,
  scope,
  job,
  run,
  onOpen,
}: Targets & { id: string; scope: Scope; job?: string | null; run?: string | null }) {
  const candidates = (aliases.get(id) ?? []).filter((a) => a.canOpen);
  const [chosen, choose] = useState("");
  if (!job) return null;
  const target = candidates.length === 1 ? candidates[0] : candidates.find((a) => a.profile === chosen);
  if (!candidates.length) return <span className="muted">Report only · {run ? "run " + run : "job " + job}</span>;
  return (
    <div className="row">
      {candidates.length > 1 && (
        <select
          className="input"
          aria-label="Open with profile"
          value={chosen}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">Choose profile</option>
          {candidates.map((a) => (
            <option key={a.profile} value={a.profile}>
              {a.profile} · {a.user}
            </option>
          ))}
        </select>
      )}
      <button
        className="btn small"
        disabled={!target}
        onClick={() =>
          target &&
          onOpen({
            profile: target.profile,
            workspaceId: id,
            user: target.user,
            kind: run ? "run" : "job",
            id: run || job,
            parent: job,
            from: Date.parse(scope.from),
            to: Date.parse(scope.until),
          })
        }
      >
        {run ? "Run " + run : "Job " + job} →
      </button>
    </div>
  );
}

function Reports({ context, warehouseName, ...targets }: Targets & { context: Context; warehouseName: string }) {
  const { scope, who } = context;
  const { sections, run, cancel, busy } = useReport(context);
  const { profile, user, workspaceId } = who;
  useEffect(() => {
    const summary = reportSummary(scope.ids, sections);
    publishSummary(summary && { profile, user, workspaceId, ...summary });
  }, [scope.ids, sections, profile, user, workspaceId]);
  useEffect(() => () => publishSummary(null), []);
  const [rank, sort] = useState<Rank>("failures");
  const [detail, inspect] = useState("");
  const reports = Object.fromEntries(metrics.map((k) => [k, sections[k]?.rows]));
  const rows = ranked(scope.ids, reports, rank);
  const total = healthRow(null, reports);
  const hasGap = metrics.some(
    (k) => !sections[k]?.rows || sections[k].truncated || coverage(scope.ids, reports[k] ?? []).missing.length > 0,
  );
  const cells = (r: ReturnType<typeof healthRow>) => (
    <>
      <td className="num">{r.dbus === undefined ? "—" : fmtNumber(r.dbus, 2)}</td>
      <td className={r.failures ? "num bad-text" : "num"}>
        {r.runs === undefined ? "—" : `${r.failures} / ${r.runs}`}
      </td>
      <td className="num">
        {r.rate === undefined ? (
          "—"
        ) : (
          <>
            {(100 * r.rate).toFixed(1)}%
            <small>
              {r.errors} / {r.queries}
            </small>
          </>
        )}
      </td>
      <td className="num">{r.p95 === undefined ? "—" : fmtSeconds(r.p95 / 1000)}</td>
      <td>{r.latest ? stamp(r.latest) : "—"}</td>
    </>
  );
  return (
    <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Workspace health</h2>
            <div className="muted">
              {dates(scope)} · {scope.ids.length} selected · 3 read-only SQL reports on {who.profile} / {warehouseName}.
              Warehouse charges apply.
            </div>
          </div>
          {busy ? (
            <button className="btn" onClick={cancel}>
              Cancel
            </button>
          ) : (
            <button
              className="btn primary"
              onClick={() => {
                inspect("");
                metrics.forEach((k) => run(k));
              }}
            >
              Refresh reports
            </button>
          )}
        </div>
        <div className="card-body ops-stack">
          {metrics.map((k) => {
            const s = sections[k];
            const { count, missing, latest } = coverage(scope.ids, s?.rows ?? []);
            return (
              <div key={k} className="row" role="status">
                <strong>{sources[k]}</strong>
                {s?.loading ? (
                  "Running…"
                ) : s?.error ? (
                  <span className="bad-text">{s.error}</span>
                ) : s?.rows ? (
                  <span>
                    {count}/{scope.ids.length} observed · Latest {stamp(latest)}
                    {missing.length > 0 && " · No visible facts for " + missing.join(", ")}
                    {s.truncated && " · Truncated"}
                  </span>
                ) : (
                  "Ready"
                )}
                {s?.at && <span className="muted">Fetched {stamp(s.at)}</span>}
                {s?.at && (
                  <button className="btn small" onClick={() => run(k)}>
                    {s.error ? "Retry" : "Refresh"}
                  </button>
                )}
              </div>
            );
          })}
          <div className="row">
            <label>
              Rank by{" "}
              <select className="input" value={rank} onChange={(e) => sort(e.target.value as Rank)}>
                <option value="failures">Failed runs, then query failure rate</option>
                <option value="rate">Query failure rate</option>
                <option value="p95">P95 query duration</option>
                <option value="dbus">DBUs</option>
                <option value="latest">Latest event</option>
              </select>
            </label>
            <span className="muted">— means unavailable or no visible facts. Regional coverage can vary.</span>
          </div>
        </div>
        <div className="data-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Workspace</th>
                <th className="num">DBUs</th>
                <th className="num">Failed / complete</th>
                <th className="num">Query failures</th>
                <th className="num">Query P95</th>
                <th>Latest event</th>
                <th>Latest failure</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <button className="btn small" onClick={() => inspect(r.id)}>
                      {label(r.id, targets.aliases.get(r.id) ?? [])} ›
                    </button>
                    <small>{targets.aliases.get(r.id)?.length ? r.id : "Report only"}</small>
                  </td>
                  {cells(r)}
                  <td>
                    <RunLink {...targets} id={r.id} scope={scope} run={r.runId} job={r.jobId} />
                  </td>
                </tr>
              ))}
              <tr>
                <td>
                  <strong>Observed totals</strong>
                  {hasGap && <small>Partial coverage</small>}
                </td>
                {cells(total)}
                <td />
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      {detail && <Evidence key={detail} id={detail} context={context} {...targets} close={() => inspect("")} />}
    </>
  );
}

const drills = {
  "cost.daily": "Daily DBUs",
  "jobs.failures": "Failed runs",
  "queries.summary": "Queries by warehouse",
  "audit.denied": "Access denials",
};
function Evidence({ context, id, close, ...targets }: Targets & { context: Context; id: string; close: () => void }) {
  const { sections, run, cancel, busy } = useReport(context);
  const [metric, pick] = useState("jobs.failures");
  const section = sections[metric];
  const top = useRef<HTMLElement>(null);
  useEffect(() => {
    top.current?.scrollIntoView({ block: "nearest" });
    top.current?.focus({ preventScroll: true });
  }, []);
  const cols = Object.keys(section?.rows?.[0] ?? {});
  return (
    <section className="card" ref={top} tabIndex={-1}>
      <div className="card-head">
        <div>
          <h2>Insights · {id}</h2>
          <div className="muted">
            {dates(context.scope)} · {context.who.profile} / {context.warehouse}
          </div>
        </div>
        <button className="btn small" onClick={close}>
          Close
        </button>
      </div>
      <div className="card-body row">
        <select className="input" aria-label="Evidence source" value={metric} onChange={(e) => pick(e.target.value)}>
          {Object.entries(drills).map(([k, name]) => (
            <option key={k} value={k}>
              {name}
            </option>
          ))}
        </select>
        {busy ? (
          <button className="btn" onClick={cancel}>
            Cancel query
          </button>
        ) : (
          <button className="btn" onClick={() => run(metric, { ...context.scope, ids: [id] })}>
            Run filtered SQL
          </button>
        )}
        {section?.loading && <span role="status">Running…</span>}
        {section?.at && <span className="muted">Fetched {stamp(section.at)}</span>}
        {section?.error && <span className="bad-text">{section.error}</span>}
        {section?.truncated && <strong>Partial results · row cap reached</strong>}
        {section?.rows?.length === 0 && <span>No visible events in this period.</span>}
      </div>
      {!!cols.length && (
        <div className="data-scroll">
          <table className="data-table">
            <thead>
              <tr>
                {cols.map((k) => (
                  <th key={k}>{k === "p95" ? "P95 (ms)" : k.replace(/_/g, " ")}</th>
                ))}
                {metric === "jobs.failures" && <th>Investigate</th>}
              </tr>
            </thead>
            <tbody>
              {section?.rows?.map((r: Rec, i) => (
                <tr key={i}>
                  {cols.map((k) => (
                    <td key={k}>{["latest", "ended"].includes(k) ? stamp(Number(r[k])) : (r[k] ?? "—")}</td>
                  ))}
                  {metric === "jobs.failures" && (
                    <td>
                      <RunLink {...targets} id={id} scope={context.scope} job={r.job_id} run={r.run_id} />
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Live({
  ids,
  aliases,
  who,
  cloud,
  reporting,
}: {
  ids: string[];
  aliases: Map<string, Alias[]>;
  who: Alias;
  cloud?: CloudStatusState;
  reporting: Observation;
}) {
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Live observations</h2>
          <p className="muted">
            Workspace API and public cloud status. Regions use each profile’s cloud and region attributes.
          </p>
        </div>
        {cloud && (
          <button className="btn small" disabled={cloud.loading} onClick={() => cloud.refresh(true)}>
            Refresh regions
          </button>
        )}
      </div>
      <div className="card-body ops-stack">
        {ids.map((id) => (
          <div key={id} className="ops-live">
            <strong>{id}</strong>
            {!aliases.get(id)?.length && <span className="muted">No connected profile</span>}
            {aliases.get(id)?.map((a) => {
              const provider = cloud?.providers.find((p) => p.id === a.cloud);
              const region = provider?.regions?.find((r) => r.id === a.region || r.name === a.region);
              const health = regionHealth(provider, region?.id ?? "", cloud?.now ?? Date.now());
              return (
                <div key={JSON.stringify([a.profile, a.user])} className="row">
                  <span>{a.profile}</span>
                  {who.profile === a.profile ? <States observation={reporting} /> : <LiveWarehouses alias={a} />}
                  <span className="muted">
                    {region
                      ? `${region.name} · ${labels[health]} · ${stamp(provider?.fetchedAt)}`
                      : "Region unavailable"}
                  </span>
                  {health !== "unknown" && region?.events?.map((e, i) => <span key={i}>{e.name}</span>)}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}

function LiveWarehouses({ alias }: { alias: Alias }) {
  const [show, set] = useState(false);
  return show ? (
    <LiveStates who={alias} />
  ) : (
    <button className="btn small" onClick={() => set(true)}>
      Check warehouses
    </button>
  );
}
function LiveStates({ who }: { who: Alias }) {
  const observation = useWarehouses(who);
  return (
    <>
      <States observation={observation} />
      <button className="btn small" disabled={observation.loading} onClick={observation.refresh}>
        Refresh
      </button>
    </>
  );
}
function States({ observation: { rows, at, loading, error } }: { observation: Observation }) {
  return (
    <span>
      {loading
        ? "Checking…"
        : error || rows?.map((w) => w.name + " · " + stateLabel(w.state)).join(", ") || "No visible warehouses"}
      {at && <small>{stamp(at)}</small>}
    </span>
  );
}
