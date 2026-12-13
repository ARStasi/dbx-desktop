import { useCallback, useEffect, useRef, useState } from "react";
import { WorkspaceService, type Overview as OverviewData, type Workspace } from "../bindings/dbx-desktop";
import { enabled } from "./shared/features";
import { PerspectiveHome, type HomeActions } from "./shared/PerspectiveHome";
import { AccessCard } from "./access/AccessCard";
import type { CapabilityState } from "./access/useCapabilities";
import { displayName, errorText, openExternal, relativeTime, stateLabel } from "./lib";
import { markConnected, markConnectionError } from "./workspaces/connectionStore";
import { effectiveSecurity, formatAttributeLabel, securityBadgeLabel } from "./workspaces/model";

const REFRESH_MS = 60_000;

export function Overview(props: {
  workspace: Workspace;
  visible: boolean;
  actions: HomeActions;
  onOpenRun?: (id: string) => void;
  onSignIn: (ws: Workspace) => void;
  onConfigure?: (ws: Workspace) => void;
  authEpoch: number;
  capabilities: CapabilityState;
}) {
  const ws = props.workspace;
  const profile = ws.profile.name;
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [, tick] = useState(0);
  const request = useRef(0);

  const load = useCallback(async () => {
    const current = ++request.current;
    setLoading(true);
    try {
      const o = await WorkspaceService.Overview(profile);
      // Ignore a response for a workspace the user has already left.
      if (current !== request.current) return;
      setData(o);
      setError("");
      if (o.authError) {
        const lower = o.authError.toLowerCase();
        markConnectionError(profile, o.authError, lower.includes("expired") || lower.includes("sign-in"));
      } else {
        markConnected(profile, o.user);
      }
    } catch (e) {
      if (current !== request.current) return;
      const msg = errorText(e);
      setError(msg);
      markConnectionError(profile, msg, false);
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [profile]);

  useEffect(() => {
    if (!props.visible) return;
    const refreshNow = () => {
      if (!document.hidden) load();
    };
    refreshNow();
    document.addEventListener("visibilitychange", refreshNow);
    const refresh = setInterval(refreshNow, REFRESH_MS);
    const clock = setInterval(() => tick((n) => n + 1), 30_000);
    return () => {
      request.current++;
      document.removeEventListener("visibilitychange", refreshNow);
      clearInterval(refresh);
      clearInterval(clock);
    };
  }, [load, props.authEpoch, props.visible]);

  const failed = data?.failedRuns ?? [];
  const warehouses = data?.warehouses ?? [];
  const running = warehouses.filter((w) => w.state === "RUNNING").length;
  const sec = effectiveSecurity(ws.meta);
  const secLabel = securityBadgeLabel(sec, ws.meta.prod);
  const attrs = Object.entries(ws.meta.attributes ?? {}).filter(([, v]) => !!v);
  const execDefaults = [
    ws.meta.execution?.defaultCatalog
      ? `Context: ${ws.meta.execution.defaultCatalog}${ws.meta.execution.defaultSchema ? `.${ws.meta.execution.defaultSchema}` : ""}`
      : "",
    ws.meta.defaultVolume ? `Volume: ${ws.meta.defaultVolume}` : "",
    ws.meta.execution?.rowLimit ? `Row cap: ${ws.meta.execution.rowLimit.toLocaleString()}` : "",
  ].filter(Boolean);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{displayName(ws)}</h1>
          <p className="muted">
            {data?.user ? `Signed in as ${data.user}` : loading ? "Connecting…" : "\u00a0"}
            {ws.meta.description ? ` · ${ws.meta.description}` : ""}
          </p>
          {(ws.meta.group || attrs.length > 0 || (ws.meta.tags?.length ?? 0) > 0 || execDefaults.length > 0) && (
            <div className="ws-dir-meta" style={{ marginTop: 6 }}>
              {ws.meta.group && <span className="ws-attr-chip">Group: {ws.meta.group}</span>}
              {secLabel && (
                <span className={`badge ${sec.readOnly ? "ro" : sec.level === "elevated" ? "warn" : "prod"}`}>
                  {sec.readOnly ? "Read-only" : secLabel === "Prod" ? "Production" : secLabel}
                </span>
              )}
              {attrs.map(([k, v]) => (
                <span key={k} className="ws-attr-chip">
                  {formatAttributeLabel(k)}: {v}
                </span>
              ))}
              {(ws.meta.tags ?? []).map((t) => (
                <span key={t} className="ws-attr-chip">
                  #{t}
                </span>
              ))}
              {execDefaults.map((d) => (
                <span key={d} className="ws-attr-chip mono">
                  {d}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="row">
          {data && <span className="muted">Updated {relativeTime(data.fetchedAt)}</span>}
          <button className="btn" onClick={load} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
          {props.onConfigure && (
            <button className="btn" onClick={() => props.onConfigure?.(ws)}>
              Configure
            </button>
          )}
          <button className="btn" onClick={() => openExternal(ws.profile.host)}>
            Open in Databricks
          </button>
        </div>
      </div>

      {enabled("X1") && (
        <PerspectiveHome
          ws={ws}
          actions={props.actions}
          access={props.capabilities}
          failed={failed}
          visible={props.visible}
        />
      )}
      {error && (
        <div className="notice error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {data?.authError && (
        <div className="notice error" role="alert">
          <div>
            <strong>Could not connect to this workspace</strong>
            <div className="muted">{data.authError}</div>
          </div>
          {ws.profile.authType === "databricks-cli" && (
            <button className="btn primary" onClick={() => props.onSignIn(ws)}>
              Sign in again
            </button>
          )}
        </div>
      )}

      {data && !data.authError && (
        <div className="grid-2">
          <section className="card" aria-labelledby="failed-h">
            <div className="card-head">
              <h2 id="failed-h">Failed runs, past 24 hours</h2>
              <span className={failed.length ? "badge prod" : "badge ok"}>{failed.length}</span>
            </div>
            {data.runsError ? (
              <div className="empty inline-error">{data.runsError}</div>
            ) : failed.length === 0 ? (
              <div className="empty">
                No failed runs.{" "}
                {data.runsChecked > 0
                  ? `${data.runsChecked} completed ${data.runsChecked === 1 ? "run" : "runs"} checked.`
                  : "No runs completed in this period."}
              </div>
            ) : (
              <ul className="list">
                {failed.map((r) => (
                  <li key={r.runId}>
                    <div className="grow">
                      <div className="title">{r.name}</div>
                      <div className="sub" title={r.message}>
                        {stateLabel(r.state)} · {relativeTime(r.endTime)}
                        {r.message ? ` · ${r.message}` : ""}
                      </div>
                    </div>
                    {props.onOpenRun && (
                      <button className="btn small" onClick={() => props.onOpenRun?.(r.runId)}>
                        Inspect
                      </button>
                    )}
                    {r.url && (
                      <button className="btn small" onClick={() => openExternal(r.url)}>
                        Open
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {data.runsTruncated && (
              <div className="card-body muted">Only the most recent {data.runsChecked} runs were checked.</div>
            )}
          </section>

          <section className="card" aria-labelledby="wh-h">
            <div className="card-head">
              <h2 id="wh-h">SQL warehouses</h2>
              <span className={running ? "badge warn" : "badge"}>{running} running</span>
            </div>
            {data.warehousesError ? (
              <div className="empty inline-error">{data.warehousesError}</div>
            ) : warehouses.length === 0 ? (
              <div className="empty">No SQL warehouses in this workspace.</div>
            ) : (
              <ul className="list">
                {warehouses.map((w) => (
                  <li key={w.id}>
                    <div className="grow">
                      <div className="title">{w.name}</div>
                      <div className="sub">
                        {[w.size, w.serverless ? "Serverless" : ""].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    <span className={w.state === "RUNNING" ? "badge warn" : "badge"}>{stateLabel(w.state)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {data && !data.authError && <AccessCard state={props.capabilities} workspace={ws} />}
    </div>
  );
}
