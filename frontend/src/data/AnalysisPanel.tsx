import { useEffect, useRef, useState } from "react";
import { SQLService, WorkspaceService, type Warehouse, type Workspace } from "../../bindings/dbx-desktop";
import type { Analysis, Identity, Table } from "../../bindings/dbx-desktop/internal/discovery/models";
import type { Result } from "../../bindings/dbx-desktop/internal/sqlexec/models";
import { displayName, errorText } from "../lib";
import { ResultsGrid } from "../sql/ResultsGrid";
import { fullName } from "./search";

interface Props {
  id: Identity;
  workspace: Workspace;
  table: Table;
  highlight?: string;
  canSQL: boolean;
  onOpenInSQL: (sql: string) => void;
}

export function AnalysisPanel(props: Props) {
  const { highlight, table, id, canSQL } = props;
  const [columns, setColumns] = useState<string[]>([]);
  const [analysis, setAnalysis] = useState<Analysis>();
  const unavailable = table.browseOnly
    ? "Browse-only access. Ask the owner for SELECT access to preview or profile."
    : !canSQL
      ? "SQL unavailable. Check your workspace settings and warehouse access."
      : !id.workspaceId
        ? "Verify the workspace ID in Your access before running SQL."
        : "";
  function review(action: string) {
    setAnalysis({ action, location: table.location, columns: action === "preview" ? [] : columns, tableId: table.id });
  }
  return (
    <>
      <section className="card">
        <div className="card-head">
          <h2>Columns · {table.columns?.length || 0}</h2>
          {!unavailable && !analysis && (
            <div className="row">
              <button className="btn small" onClick={() => review("preview")}>
                Preview
              </button>
              <button className="btn small" disabled={!columns.length} onClick={() => review("profile")}>
                Profile {columns.length || ""}
              </button>
            </div>
          )}
        </div>
        <p className="card-body muted">
          {unavailable ||
            "Select up to 20 scalar columns for exact null and distinct counts, plus ranges for numbers and dates."}
        </p>
        {analysis && !unavailable && <Review {...props} analysis={analysis} close={() => setAnalysis(undefined)} />}
        {!!table.columns?.length && (
          <div className="data-scroll">
            <table className="data-columns">
              <thead>
                <tr>
                  <th>Column</th>
                  <th>Type</th>
                  <th>Nullable</th>
                  <th>Comment</th>
                </tr>
              </thead>
              <tbody>
                {table.columns.map((c) => (
                  <tr key={c.name} className={highlight === c.name ? "match" : ""}>
                    <th scope="row">
                      <label>
                        {!unavailable && (
                          <input
                            type="checkbox"
                            checked={columns.includes(c.name)}
                            disabled={!!analysis || (columns.length >= 20 && !columns.includes(c.name))}
                            onChange={(e) =>
                              setColumns(e.target.checked ? [...columns, c.name] : columns.filter((n) => n !== c.name))
                            }
                          />
                        )}{" "}
                        {c.name}
                      </label>
                    </th>
                    <td className="mono">{c.type}</td>
                    <td>{c.nullable ? "Yes" : "No"}</td>
                    <td>{c.comment}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function Review(props: Props & { analysis: Analysis; close: () => void }) {
  const { id, workspace: ws, analysis } = props;
  const [plan, setPlan] = useState("");
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseId, setWarehouseId] = useState(ws.meta.execution?.defaultWarehouseId ?? "");
  const [error, setError] = useState("");
  const [allowStart, setAllowStart] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Result>();
  const [started, setStarted] = useState(0);
  const current = useRef<ReturnType<typeof WorkspaceService.RunDiscovery>>();
  useEffect(() => {
    let disposed = false;
    setPlan("");
    setError("");
    setAllowStart(false);
    const draft = WorkspaceService.DiscoveryPlan(id, analysis);
    const list = SQLService.ListWarehouses(id.profile);
    Promise.all([draft, list]).then(
      ([sql, wh]) => {
        if (disposed) return;
        setPlan(sql);
        setWarehouses(wh ?? []);
        setWarehouseId((old) => (wh?.some((w) => w.id === old) ? old : (wh?.[0]?.id ?? "")));
      },
      (e) => {
        if (!disposed) setError(errorText(e));
      },
    );
    return () => {
      disposed = true;
      draft.cancel();
      list.cancel();
      current.current?.cancel();
      current.current = undefined;
    };
  }, [id, analysis, epoch]);
  const target = warehouses.find((w) => w.id === warehouseId);
  const preview = analysis.action === "preview";
  async function run() {
    if (!target || current.current) return;
    setError("");
    setRunning(true);
    setStarted(Date.now());
    const call = WorkspaceService.RunDiscovery(id, analysis, { warehouseId, reviewedSql: plan, allowStart });
    current.current = call;
    try {
      const res = await call;
      if (current.current === call) setResult(res);
    } catch (e) {
      if (current.current === call) setError(errorText(e));
    } finally {
      if (current.current === call) {
        current.current = undefined;
        setRunning(false);
      }
    }
  }
  return (
    <div className="card-body data-review">
      <div className="row">
        <strong>
          {preview ? "Preview" : "Column profile"} · {displayName(ws)} · {id.workspaceId}
        </strong>
        <span className="muted">{id.user}</span>
        {!running && (
          <button className="link" onClick={props.close}>
            Close
          </button>
        )}
      </div>
      {!plan && !error && <p role="status">Checking current metadata and warehouses…</p>}
      {error && (
        <p role="alert">
          {error}{" "}
          <button className="link" onClick={() => setEpoch((n) => n + 1)}>
            Review again
          </button>
        </p>
      )}
      {plan && (
        <>
          <p>
            {preview ? "Unordered first rows from " : "Exact aggregates over all accessible rows in "}
            {fullName(analysis.location)}. A result limit does not cap warehouse work.
          </p>
          <pre>{plan}</pre>
          <div className="row">
            {warehouses.length ? (
              <select
                className="input small"
                aria-label="SQL warehouse"
                value={warehouseId}
                disabled={running || !!result}
                onChange={(e) => {
                  setWarehouseId(e.target.value);
                  setAllowStart(false);
                }}
              >
                {warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} · {w.size} · {w.state}
                  </option>
                ))}
              </select>
            ) : (
              <span>No visible SQL warehouses. Check your warehouse access.</span>
            )}
            <button className="btn small" disabled={running} onClick={() => props.onOpenInSQL(plan)}>
              Open in SQL
            </button>
          </div>
          {target && !result && (
            <>
              {target.state !== "RUNNING" && (
                <label>
                  <input
                    type="checkbox"
                    checked={allowStart}
                    disabled={running}
                    onChange={(e) => setAllowStart(e.target.checked)}
                  />{" "}
                  Allow this query to start the warehouse and incur charges.
                </label>
              )}
              <div className="row">
                <button
                  className="btn primary"
                  disabled={running || !!error || (target.state !== "RUNNING" && !allowStart)}
                  onClick={run}
                >
                  {running ? "Running…" : preview ? "Run preview" : "Run profile"}
                </button>
                {running && (
                  <button
                    className="btn"
                    onClick={() => {
                      current.current?.cancel();
                      current.current = undefined;
                      setRunning(false);
                      setError("Cancellation requested.");
                    }}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </>
          )}
          {result && (
            <>
              <p role="status">
                {result.status} · {new Date(started).toLocaleString()} · {result.rows?.length ?? 0} rows returned
                {result.truncated && " · Truncated"} {result.error}
              </p>
              {!!result.columns?.length && (
                <div className="data-sample">
                  <ResultsGrid columns={result.columns} rows={result.rows ?? []} />
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
