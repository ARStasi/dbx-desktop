import { useEffect, useMemo, useRef, useState } from "react";
import {
  SecretService,
  SQLService,
  WorkspaceService,
  type PrincipalOption,
  type Warehouse,
  type Workspace,
} from "../../bindings/dbx-desktop";
import type {
  EvidencePage,
  EvidenceRequest,
  GrantReport,
  Identity,
  Location,
  Membership,
  Table,
} from "../../bindings/dbx-desktop/internal/discovery/models";
import { useAllCapabilities } from "../access/useCapabilities";
import { errorText, openExternal } from "../lib";
import { enabled } from "../shared/features";
import { explain, impact, jobUsage, latestProducer, mergeEdges, neighbors, reviewFindings } from "./evidence";
import { fullName } from "./search";

type Props = {
  id: Identity;
  workspace: Workspace;
  table: Table;
  tags?: string[];
  canSQL: boolean;
  url: string;
  onOpenRun?: (id: string) => void;
};
type Review = { principal: PrincipalOption; membership?: Membership; report: GrantReport };
const stamp = (ms: number) => (ms ? new Date(ms).toLocaleString() : "Unknown");
const scopeLabel = (id: Identity) => [id.workspaceId, id.user].join(" · ");
const label = (p: PrincipalOption) => p.kind.replace("_", " ") + " · " + p.name;
const maxNodes = 10;

export function EvidencePanel(props: Props) {
  const [panel, setPanel] = useState<"access" | "lineage">();
  const metastore = useAllCapabilities()[props.id.profile]?.caps?.metastore ?? "";
  const allowed =
    props.canSQL &&
    !!props.id.workspaceId &&
    !!metastore &&
    !!props.table.id &&
    !props.workspace.meta.visibility?.hiddenViews?.includes("insights");
  function toggle(name: "access" | "lineage") {
    setPanel(panel === name ? undefined : name);
  }
  return (
    <section className="card data-evidence">
      <div className="card-head">
        <h2>Evidence</h2>
        <div className="row">
          {enabled("O4") && (
            <button className="btn small" aria-expanded={panel === "access"} onClick={() => toggle("access")}>
              Access & review
            </button>
          )}
          {enabled("X3") && (
            <button className="btn small" aria-expanded={panel === "lineage"} onClick={() => toggle("lineage")}>
              Lineage & impact
            </button>
          )}
        </div>
      </div>
      {panel === "access" && enabled("O4") && <GrantsView {...props} />}
      {panel &&
        ((panel === "lineage" && enabled("X3")) || (panel === "access" && enabled("O4"))) &&
        (allowed ? (
          <Observations key={panel} {...props} metastore={metastore} audit={panel === "access"} />
        ) : (
          <p className="card-body muted">
            Historical evidence needs verified table, metastore and workspace IDs, SQL access and visible Insights.
          </p>
        ))}
    </section>
  );
}

function ExportReview({
  id,
  name,
  scope,
  headers,
  rows,
}: {
  id: Identity;
  name: string;
  scope: string;
  headers: string[];
  rows: string[][];
}) {
  const [message, setMessage] = useState("");
  async function save() {
    try {
      await WorkspaceService.VerifyResource(id.profile, id.user, id.workspaceId, "data");
      const path = await SQLService.SaveResult(name, "csv", { headers, rows, scope }, "");
      setMessage(path ? "Saved " + path + " with a companion scope file." : "");
    } catch (e) {
      setMessage(errorText(e));
    }
  }
  if (!id.workspaceId || !rows.length) return null;
  return (
    <details>
      <summary>Review metadata export</summary>
      <p>Review names, IDs and permissions before saving this local CSV. {scope}</p>
      <div className="data-scroll">
        <table className="data-columns">
          <thead>
            <tr>
              {headers.map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                {row.map((v, j) => (
                  <td key={j}>{v}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button className="btn small" onClick={save}>
        Save reviewed CSV…
      </button>{" "}
      <span role="status">{message}</span>
    </details>
  );
}

function GrantsView(props: Props) {
  const { id, table, tags } = props;
  const self: PrincipalOption = { kind: "user", name: id.user, displayName: id.user };
  const [principal, choose] = useState(self);
  const [term, setTerm] = useState("");
  const [options, setOptions] = useState<PrincipalOption[]>([]);
  const [privilege, setPrivilege] = useState("SELECT");
  const [error, setError] = useState("");
  const [review, setReview] = useState<Review>();
  const [loading, setLoading] = useState(false);
  const location = table.location;
  const key =
    "dbx.requiredTags." + JSON.stringify([id.profile, id.workspaceId, id.user, location.catalog, location.schema]);
  const [required, setRequired] = useState(() => localStorage.getItem(key) ?? "");
  const requests = useRef<{ cancel: () => unknown }[]>([]);
  const epoch = useRef(0);
  function cancel() {
    epoch.current++;
    requests.current.forEach((r) => r.cancel());
    requests.current = [];
  }
  useEffect(() => cancel, []);
  async function lookup() {
    cancel();
    setError("");
    setOptions([]);
    setLoading(true);
    const seq = epoch.current;
    try {
      const check = WorkspaceService.VerifyResource(id.profile, id.user, id.workspaceId, "data");
      requests.current = [check];
      await check;
      if (seq !== epoch.current) return;
      const search = SecretService.SearchPrincipals(id.profile, term.trim());
      requests.current = [search];
      const r = await search;
      if (seq !== epoch.current) return;
      setOptions(r.items ?? []);
      if (!r.items?.length) setError("No verified directory matches. Entries may be restricted.");
    } catch (e) {
      if (seq === epoch.current) setError(errorText(e));
    } finally {
      if (seq === epoch.current) setLoading(false);
    }
  }
  async function inspect() {
    cancel();
    setReview(undefined);
    setError("");
    setLoading(true);
    const seq = epoch.current;
    const grant = WorkspaceService.VisibleGrants(id, location);
    const group = WorkspaceService.PrincipalGroups(id, principal.kind, principal.name);
    requests.current = [grant, group];
    try {
      const [report, membership] = await Promise.all([grant, group.catch(() => undefined)]);
      if (seq === epoch.current) setReview({ principal, report, membership });
    } catch (e) {
      if (seq === epoch.current) setError(errorText(e));
    } finally {
      if (seq === epoch.current) setLoading(false);
    }
  }
  const findings = reviewFindings(review?.report, tags, required.split(","), table.browseOnly);
  const steps = review && explain(review.report, principal.name, review.membership, privilege);
  const rows =
    review?.report.scopes?.flatMap(
      (s) =>
        s.grants?.map((g) => [
          s.name,
          s.owner,
          g.principal || "Unresolved",
          g.privilege,
          g.inheritedFrom,
          stamp(s.fetchedAt),
        ]) ?? [],
    ) ?? [];
  return (
    <div className="card-body data-review">
      <div className="row">
        <strong>Explain a privilege</strong>
        <button className="link" onClick={() => openExternal(props.url)}>
          Manage in Databricks ↗
        </button>
      </div>
      <p className="muted">
        Unity Catalog and SCIM metadata · {scopeLabel(id)}. Only the signed-in identity is used. No data query tests
        another principal’s rights.
      </p>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          lookup();
        }}
      >
        <input
          type="search"
          className="input small"
          placeholder="Find a user, group or service principal"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          aria-label="Search directory"
        />
        <button className="btn small" disabled={!term.trim() || loading || !id.workspaceId}>
          Find
        </button>
      </form>
      <div className="row">
        <select
          className="input small"
          aria-label="Principal"
          value={label(principal)}
          disabled={loading}
          onChange={(e) => {
            choose(options.find((p) => label(p) === e.target.value) ?? self);
            setReview(undefined);
            setError("");
          }}
        >
          <option value={label(self)}>Me · {id.user}</option>
          {[
            ...new Map(
              [principal, ...options].filter((p) => label(p) !== label(self)).map((p) => [label(p), p]),
            ).values(),
          ].map((p) => (
            <option key={label(p)} value={label(p)}>
              {label(p)}
            </option>
          ))}
        </select>
        <select
          className="input small"
          aria-label="Privilege"
          value={privilege}
          onChange={(e) => setPrivilege(e.target.value)}
        >
          <option value="SELECT">Table or view · SELECT</option>
          {!table.kind.includes("VIEW") && <option value="MODIFY">Table · MODIFY</option>}
          <option value="USE_SCHEMA">Schema · USE SCHEMA</option>
          <option value="USE_CATALOG">Catalog · USE CATALOG</option>
        </select>
        <button className="btn small" onClick={inspect} disabled={loading}>
          {review ? "Refresh grants" : "Check grants"}
        </button>
        {loading && (
          <button
            className="link"
            onClick={() => {
              cancel();
              setLoading(false);
            }}
          >
            Cancel
          </button>
        )}
      </div>
      {loading && <span role="status">Checking visible evidence…</span>}
      {error && <p role="alert">{error}</p>}
      {review && (
        <>
          <p>
            SCIM groups · {review.membership ? stamp(review.membership.fetchedAt) : "Unavailable"} ·{" "}
            {review.membership?.groups?.join(", ") || "None visible"}
          </p>
          {!review.membership?.complete && (
            <strong>Incomplete membership evidence. Additional groups may apply.</strong>
          )}
          <div className="data-scroll">
            <table className="data-columns">
              <thead>
                <tr>
                  <th>Required privilege</th>
                  <th>Effective grants</th>
                  <th>Coverage</th>
                </tr>
              </thead>
              <tbody>
                {steps?.map((s) => (
                  <tr key={s.need}>
                    <th scope="row">
                      {s.need}
                      <br />
                      {s.scope?.name}
                      <br />
                      <small>{stamp(s.scope?.fetchedAt ?? 0)}</small>
                    </th>
                    <td>
                      {s.matches.map((m, i) => (
                        <div key={i}>{m}</div>
                      ))}
                      Owner · {s.scope?.owner || "Unknown"}
                    </td>
                    <td>
                      {s.status}
                      <br />
                      {!s.scope?.complete
                        ? "Grant pages unavailable or truncated"
                        : !s.scope.authoritative
                          ? "Visibility may be limited"
                          : "All pages as owner"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted">
            {review.report.policy ? "A row filter or column mask was reported. " : ""}Row policies, dynamic views,
            indirect memberships and external restrictions may change access. A grant path does not verify access to a
            row or value.
          </p>
          <ExportReview
            id={id}
            name="visible-grants"
            headers={["Object", "Owner", "Principal", "Privilege", "Inherited from", "Fetched"]}
            rows={rows}
            scope={
              "Unity Catalog effective grants · " +
              scopeLabel(id) +
              " · " +
              fullName(location) +
              " · Visible metadata only. Membership and data policies may be incomplete."
            }
          />
        </>
      )}
      <strong>Review queue · {fullName(location)}</strong>
      <label>
        Required tags for {location.catalog}.{location.schema}
        <input
          className="input"
          placeholder="Comma-separated tag keys"
          value={required}
          onChange={(e) => {
            setRequired(e.target.value);
            localStorage.setItem(key, e.target.value);
          }}
        />
      </label>
      {(table.browseOnly || !tags) && (
        <span>Owner or tag visibility is limited. Missing metadata cannot be confirmed.</span>
      )}
      <ul>
        {findings.map((f) => (
          <li key={f}>
            {f} · Owner {table.owner || "unknown"}
          </li>
        ))}
      </ul>
      {!findings.length && (
        <p className="muted">
          No findings in checked metadata. {review ? "" : "Check grants to review unresolved principals and ownership."}
        </p>
      )}
    </div>
  );
}

type Load = { query: EvidenceRequest; sql: string };
type HistoryProps = Props & { audit: boolean; metastore: string };
const iso = (d: number) => new Date(d).toISOString().slice(0, 10);
const day = 86400000;
const locationOf = (full: string): Location => {
  const [catalog, schema, table] = full.split(".");
  return { catalog, schema, table };
};

function Observations(props: HistoryProps) {
  const [from, setFrom] = useState(() => iso(Date.now() - 29 * day));
  const [until, setUntil] = useState(() => iso(Date.now()));
  const valid =
    !!from &&
    !!until &&
    Number.isFinite(Date.parse(from)) &&
    Number.isFinite(Date.parse(until)) &&
    Date.parse(until) >= Date.parse(from) &&
    Date.parse(until) - Date.parse(from) < 90 * day &&
    Date.parse(until) <= Date.now();
  return (
    <>
      <div className="card-body data-review">
        <strong>{props.audit ? "Recent permission and object changes" : "Observed lineage and proposed impact"}</strong>
        <div className="row">
          <label>
            From <input type="date" className="input small" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            Through{" "}
            <input type="date" className="input small" value={until} onChange={(e) => setUntil(e.target.value)} />
          </label>
          <span className="muted">UTC · up to 90 days</span>
        </div>
      </div>
      {!valid && (
        <p className="card-body" role="status">
          Choose a valid range of up to 90 days ending no later than today.
        </p>
      )}
      {valid && <History key={from + until} {...props} from={from} until={iso(Date.parse(until) + day)} />}
    </>
  );
}

function History(props: HistoryProps & { from: string; until: string }) {
  const { id, workspace, table, audit, from, until, metastore } = props;
  const root = fullName(table.location);
  const [warehouse, setWarehouse] = useState(workspace.meta.execution?.defaultWarehouseId ?? "");
  const [list, setList] = useState<Warehouse[]>([]);
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<Load>();
  const [error, setError] = useState("");
  const [pages, setPages] = useState<{ q: EvidenceRequest; data: EvidencePage }[]>([]);
  const [costs, setCosts] = useState<Record<string, EvidencePage>>({});
  const [filter, setFilter] = useState("");
  const [change, setChange] = useState("");
  const active = useRef<{ cancel: () => unknown }>();
  const epoch = useRef(0);
  const rows = useMemo(() => {
    const raw = pages.flatMap((p) => p.data.observations ?? []);
    return audit ? raw : mergeEdges(raw);
  }, [pages, audit]);
  const expanded = [...new Set(pages.map((p) => fullName(p.q.location)))];
  const candidates = neighbors(rows, root, expanded);
  const latest = latestProducer(rows, root);
  const shown = (change ? impact(rows, root) : rows).filter((r) =>
    [r.source, r.target, r.entity, r.entityId, r.runId, r.owner]
      .join(" ")
      .toLowerCase()
      .includes(filter.trim().toLowerCase()),
  );
  const { jobs, billed, sum } = jobUsage(rows, costs);
  const selected = list.find((w) => w.id === warehouse && w.state === "RUNNING");
  function stop() {
    epoch.current++;
    void active.current?.cancel();
    active.current = undefined;
  }
  useEffect(() => stop, []);
  async function review(kind: string, location = table.location, page = 0, jobId = "") {
    stop();
    setPlan(undefined);
    setError("");
    setBusy(true);
    const seq = epoch.current;
    try {
      let object = table;
      if (fullName(location) !== root) {
        const detail = WorkspaceService.DiscoveryTable(id, location);
        active.current = detail;
        object = await detail;
        if (seq !== epoch.current) return;
      }
      const q = { identity: id, kind, location, tableId: object.id, metastore, from, until, page, jobId };
      const preview = WorkspaceService.EvidencePlan(q);
      active.current = preview;
      const sql = await preview;
      if (seq !== epoch.current) return;
      const wh = SQLService.ListWarehouses(id.profile);
      active.current = wh;
      const warehouses = (await wh)?.filter((w) => w.state === "RUNNING") ?? [];
      if (seq !== epoch.current) return;
      setPlan({ query: q, sql });
      setList(warehouses);
      setWarehouse((old) => (warehouses.some((w) => w.id === old) ? old : (warehouses[0]?.id ?? "")));
    } catch (e) {
      if (epoch.current === seq) setError(errorText(e));
    } finally {
      if (seq === epoch.current) {
        setBusy(false);
        active.current = undefined;
      }
    }
  }
  async function run() {
    if (!selected || !plan || active.current) return;
    const q = plan.query;
    const seq = ++epoch.current;
    const call = WorkspaceService.ReadEvidence(q, { warehouseId: warehouse, reviewedSql: plan.sql, allowStart: false });
    active.current = call;
    setBusy(true);
    setError("");
    try {
      const data = await call;
      if (seq !== epoch.current) return;
      if (q.kind === "cost") setCosts((prev) => ({ ...prev, [q.jobId]: data }));
      else if (q.page === 0 && fullName(q.location) === root) {
        setPages([{ q, data }]);
        setCosts({});
      } else setPages((prev) => [...prev, { q, data }]);
      setPlan(undefined);
    } catch (e) {
      if (seq === epoch.current) {
        if (q.kind !== "cost") {
          setPages([]);
          setCosts({});
        }
        setError(errorText(e));
      }
    } finally {
      if (seq === epoch.current) {
        setBusy(false);
        active.current = undefined;
      }
    }
  }
  const scope = [
    scopeLabel(id),
    metastore,
    root,
    "UTC " + from + " through " + iso(Date.parse(until) - day),
    audit
      ? "system.access.audit · selected actions only"
      : "system.access.table_lineage · observed direct relationships only",
    "Partial coverage. Missing observations do not rule out dependencies.",
    change ? "Proposed change · " + change + " · Table-level evidence only." : "",
    filter && "Filter · " + filter,
  ]
    .filter(Boolean)
    .join(" · ");
  const source = audit ? "system.access.audit" : "system.access.table_lineage";
  const more = pages.filter(
    ({ q, data }) =>
      data.more && !pages.some((p) => fullName(p.q.location) === fullName(q.location) && p.q.page > q.page),
  );
  return (
    <div className="card-body data-review">
      <div className="row">
        <button className="btn small" disabled={busy} onClick={() => review(audit ? "audit" : "lineage")}>
          Review {pages.length ? "refresh" : audit ? "audit SQL" : "lineage SQL"}
        </button>
        <span className="muted">
          {source} · {scopeLabel(id)}
        </span>
        {busy && (
          <>
            <span role="status">Checking evidence…</span>
            <button
              className="link"
              onClick={() => {
                stop();
                setBusy(false);
                setError("Cancelled.");
              }}
            >
              Cancel
            </button>
          </>
        )}
      </div>
      {error && (
        <div role="alert">
          {error} {pages.length > 0 && "Previous evidence may be stale."}
        </div>
      )}
      {plan && (
        <>
          <strong>
            {plan.query.kind} · {fullName(plan.query.location)} {plan.query.jobId && "· Job " + plan.query.jobId} · Page{" "}
            {plan.query.page + 1}
          </strong>
          <p>{scope} · Warehouse work is billable. A row cap does not bound the scan.</p>
          <pre>{plan.sql}</pre>
          <div className="row">
            {list.length ? (
              <select
                className="input small"
                aria-label="Evidence warehouse"
                disabled={busy}
                value={warehouse}
                onChange={(e) => setWarehouse(e.target.value)}
              >
                {list.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} · {w.size}
                  </option>
                ))}
              </select>
            ) : (
              <span>No running warehouse. Start one in SQL and review again.</span>
            )}
            <button className="btn primary" disabled={!selected || busy} onClick={run}>
              Run reviewed query
            </button>
            <button className="btn" disabled={busy} onClick={() => setPlan(undefined)}>
              Dismiss
            </button>
          </div>
        </>
      )}
      {!!pages.length && (
        <>
          <p className="muted">
            Fetched {stamp(pages[pages.length - 1].data.fetchedAt)} ·{" "}
            {pages.some((p) => p.data.partial) ? "Partial or restricted page. " : ""}Coverage is limited to visible
            events. Missing events cannot establish absence.
          </p>
          {!audit && (
            <>
              <p>
                Root owner · {table.owner || "Unknown"} ·{" "}
                {latest
                  ? "Latest observed successful producer · Job " + latest.entityId + " · " + stamp(latest.observedAt)
                  : "No verified successful producer in loaded evidence."}{" "}
                Event time does not certify data freshness.
              </p>
              <div className="row">
                <select
                  aria-label="Proposed change"
                  className="input small"
                  value={change}
                  onChange={(e) => setChange(e.target.value)}
                >
                  <option value="">All observed relationships</option>
                  <option value="Table change">Propose a table change</option>
                  {table.columns?.map((c) => (
                    <option key={c.name} value={"Remove " + c.name}>
                      Propose removing {c.name}
                    </option>
                  ))}
                </select>
                {change && <strong>Possible consumers · table-level evidence only. Exact column use unknown.</strong>}
              </div>
            </>
          )}
          <input
            className="input"
            type="search"
            value={filter}
            aria-label="Filter evidence"
            placeholder="Filter observed evidence"
            onChange={(e) => setFilter(e.target.value)}
          />
          {!shown.length ? (
            <p>No matching authorized observations in the loaded pages.</p>
          ) : (
            <>
              {!audit && (
                <details open>
                  <summary>Directed graph · latest visible relationships</summary>
                  <div className="data-graph" aria-hidden="true">
                    {shown.map((r, i) => (
                      <div key={i}>
                        <span>{r.source || "Read source unknown"}</span>
                        <b>
                          → {r.entity || "Process"} {r.entityId} →
                        </b>
                        <span>{r.target || "Consumer only"}</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
              <div className="data-scroll">
                <table className="data-columns">
                  <caption>
                    {audit ? "Audit review queue · changes and attempts" : "Observed edges · source to consumer"}
                  </caption>
                  <thead>
                    <tr>
                      <th>{audit ? "Action" : "Read → write"}</th>
                      <th>{audit ? "Actor" : "Entity"}</th>
                      <th>{audit ? "HTTP status" : "Owner of linked object"}</th>
                      <th>Observed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((r, i) => (
                      <tr key={i}>
                        <td>{audit ? r.entity : (r.source || "Unknown") + " → " + (r.target || "Read only")}</td>
                        <td>
                          {audit ? (
                            r.source || "Unknown"
                          ) : (
                            <>
                              {r.entity || "Unknown"} {r.entityId} {r.state}
                              {r.runId && props.onOpenRun && (
                                <button className="link" onClick={() => props.onOpenRun?.(r.runId)}>
                                  Run {r.runId}
                                </button>
                              )}
                            </>
                          )}
                        </td>
                        <td>{audit ? r.state : r.owner || "Unknown"}</td>
                        <td>{stamp(r.observedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <ExportReview
                id={id}
                name={audit ? "grant-audit" : "lineage"}
                scope={scope + " · Fetched " + stamp(pages[pages.length - 1].data.fetchedAt)}
                headers={[audit ? "Actor" : "Source", "Target", "Entity", "ID", "Run", "State", "Owner", "Observed"]}
                rows={shown.map((r) => [
                  r.source,
                  r.target,
                  r.entity,
                  r.entityId,
                  r.runId,
                  r.state,
                  r.owner,
                  stamp(r.observedAt),
                ])}
              />
            </>
          )}
          {!audit && (
            <>
              <div className="row">
                <span>
                  Expanded {expanded.length} / {maxNodes} objects · 10 pages per object maximum
                </span>
                {more.map(({ q }) => (
                  <button
                    className="btn small"
                    key={fullName(q.location)}
                    disabled={busy}
                    onClick={() => review("lineage", q.location, q.page + 1)}
                  >
                    Next page · {fullName(q.location)}
                  </button>
                ))}
              </div>
              {expanded.length < maxNodes && !!candidates.length && (
                <details>
                  <summary>Expand another object</summary>
                  {candidates.map((n) => (
                    <button
                      className="data-result"
                      key={n}
                      disabled={busy}
                      onClick={() => review("lineage", locationOf(n))}
                    >
                      Review one hop · {n}
                    </button>
                  ))}
                </details>
              )}
              {enabled("O2") && !!jobs.length && (
                <details>
                  <summary>Job usage · separate billing query per job</summary>
                  <p>
                    All attributed DBUs for each job over the selected UTC period. Usage cannot be assigned to
                    individual output tables.
                  </p>
                  {!!billed.length && (
                    <p>
                      <strong>{sum.toLocaleString(undefined, { maximumFractionDigits: 6 })} DBUs</strong> across{" "}
                      {billed.length} of {jobs.length} observed jobs · {from} through {iso(Date.parse(until) - day)} UTC
                      · system.billing.usage
                    </p>
                  )}
                  {jobs.map((j) => (
                    <div className="row" key={j}>
                      Job {j} ·{" "}
                      {costs[j] ? (
                        <span>
                          {costs[j].dbus ? costs[j].dbus + " DBUs" : "Unavailable"} · {stamp(costs[j].fetchedAt)}
                        </span>
                      ) : (
                        <button className="link" disabled={busy} onClick={() => review("cost", table.location, 0, j)}>
                          Review cost SQL
                        </button>
                      )}
                    </div>
                  ))}
                </details>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
