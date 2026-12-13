import { useEffect, useState } from "react";
import {
  ProjectService,
  SQLService,
  WorkspaceService,
  type FailedRun,
  type ProjectSummary,
  type Workspace,
} from "../../bindings/dbx-desktop";
import type { Location } from "../../bindings/dbx-desktop/internal/discovery/models";
import type { File } from "../../bindings/dbx-desktop/internal/queries/models";
import { relativeTime } from "../lib";
import { useOperationsSummary } from "../operations/summary";
import { useMonitors } from "../operations/watchStore";
import { fullName } from "../data/search";
import { isViewVisible, type WorkspaceView } from "../workspaces/model";
import type { CapabilityState } from "../access/useCapabilities";
import { enabled } from "./features";
import { sameIdentity, type ResourceRef } from "./resource";
import { names, perspective, pins, titles, type Perspective } from "./perspectives";

function read<T>(key: string): T[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
export interface HomeActions {
  view: (view: WorkspaceView) => void;
  openResource: (ref: ResourceRef) => void;
  projects: (id?: string) => void;
  operations: () => void;
  sql: (file: File) => void;
  workbook?: (path: string) => void;
}
export function PerspectiveHome({
  ws,
  actions,
  access,
  failed,
  visible,
}: {
  ws: Workspace;
  actions: HomeActions;
  access: CapabilityState;
  failed: FailedRun[];
  visible: boolean;
}) {
  const profile = ws.profile.name;
  const key = "dbx.home." + JSON.stringify([profile, ws.profile.host]);
  const [mode, setMode] = useState<Perspective>(() => perspective(localStorage.getItem(key) ? key : "dbx.home"));
  const [custom, setCustom] = useState<WorkspaceView[]>(() => read(key + ".pins"));
  const [projects, setProjects] = useState<(ProjectSummary & { checks?: string })[]>([]);
  const [books, setBooks] = useState<string[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [tables, setTables] = useState<string[]>([]);
  const summary = useOperationsSummary();
  const monitors = useMonitors();
  const caps = access.caps;
  const views = (Object.keys(titles) as WorkspaceView[]).filter(
    (v) => v !== "overview" && isViewVisible(ws, v, access.has),
  );
  const links = pins(mode, custom, views);
  const update = (order: WorkspaceView[]) => {
    setCustom(order);
    localStorage.setItem(key + ".pins", JSON.stringify(order));
  };
  const dev = mode === "Developer",
    analyst = mode === "Analyst",
    admin = mode === "Admin";
  const jobs = views.includes("jobs"),
    sql = views.includes("sql"),
    data = views.includes("data"),
    ops = enabled("O1") && !ws.meta.visibility?.hiddenViews?.includes("insights");
  const allowed = !!caps?.user && !caps.authError && !!caps.workspaceId;
  const favoritesKey = JSON.stringify([profile, caps?.user, caps?.workspaceId || ws.profile.host]);
  const stars = read<string>(
    "dbx.jobs.stars." + JSON.stringify([profile, caps?.workspaceId || ws.profile.host, caps?.user]),
  );
  const watched = failed.filter((r) => stars.includes(r.jobId));
  useEffect(() => {
    setBooks([]);
    setTables([]);
    setFiles([]);
    setProjects([]);
    if (!visible || !allowed || !caps) return;
    let alive = true;
    const id = { profile, user: caps.user, workspaceId: caps.workspaceId };
    if (dev)
      ProjectService.ListProjects()
        .then(async (list) => {
          const recent = (list ?? [])
            .filter((p) => p.exists && p.stageProfiles?.[p.activeStage] === profile)
            .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
            .slice(0, 3);
          if (!alive) return;
          setProjects(recent);
          if (!enabled("D2")) return;
          for (const p of recent) {
            if (!alive) return;
            const plan = await ProjectService.ProjectChecks(p.id, p.activeStage, id).catch(() => null);
            const checks = !plan
              ? "Checks unavailable"
              : !plan.target.required?.length
                ? "No required checks"
                : plan.missing?.length
                  ? plan.missing.length + " outstanding"
                  : "Checks passed";
            if (alive) setProjects((cur) => cur.map((x) => (x.id === p.id ? { ...x, checks } : x)));
          }
        })
        .catch(() => {});
    if (analyst && sql && enabled("A2") && enabled("A3"))
      SQLService.RecentWorkbooks(id)
        .then((paths) => {
          if (alive) setBooks(paths ?? []);
        })
        .catch(() => {});
    if (analyst && sql)
      SQLService.ListQueryFiles(profile)
        .then((list) => {
          if (alive) setFiles((list ?? []).sort((a, b) => b.modified - a.modified).slice(0, 3));
        })
        .catch(() => {});
    const calls =
      analyst && data
        ? read<Location>("dbx.tables." + favoritesKey)
            .filter((x) => x?.catalog && x?.schema && x?.table)
            .slice(0, 3)
            .map((l) => WorkspaceService.DiscoveryTable(id, l))
        : [];
    for (const call of calls)
      call
        .then((t) => {
          if (alive) setTables((a) => [...a, fullName(t.location)]);
        })
        .catch(() => {});
    return () => {
      alive = false;
      calls.forEach((c) => void c.cancel());
    };
  }, [visible, profile, allowed, caps, dev, analyst, sql, data, favoritesKey, ws.meta.visibility]);
  const incidentCount = monitors
    .filter((m) => sameIdentity(m.rule.who, caps))
    .flatMap((m) => m.history)
    .filter((i) => i.status === "open").length;
  return (
    <section className="card card-body home-prefs">
      <div className="row">
        <label>
          Home{" "}
          <select
            className="input"
            aria-label="Home perspective"
            value={mode}
            onChange={(e) => {
              const next = e.target.value as Perspective;
              setMode(next);
              localStorage.setItem(key, next);
            }}
          >
            {names.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        {mode !== "Classic" && (
          <>
            <span className="muted">
              {profile} · {ws.meta.attributes?.environment || ws.profile.host}
              {ws.meta.prod ? " · Production" : ""}
            </span>
            <button className="link" onClick={() => localStorage.setItem("dbx.home", mode)}>
              Make default
            </button>
          </>
        )}
        <button
          className="link"
          onClick={() => {
            localStorage.removeItem(key);
            localStorage.removeItem(key + ".pins");
            setCustom([]);
            setMode(perspective("dbx.home"));
          }}
        >
          Use default
        </button>
        <button
          className="link"
          onClick={() => {
            localStorage.removeItem("dbx.home");
            localStorage.removeItem(key);
            localStorage.removeItem(key + ".pins");
            setMode("Classic");
            setCustom([]);
          }}
        >
          Reset
        </button>
      </div>
      {mode !== "Classic" && allowed && (
        <>
          <div className="row">
            {dev && (
              <button className="btn small" onClick={() => actions.projects()}>
                Projects
              </button>
            )}
            {admin && ops && (
              <button className="btn small" onClick={actions.operations}>
                Operations
              </button>
            )}
            {links.map((v, i) => (
              <span key={v}>
                <button className="btn small" onClick={() => actions.view(v)}>
                  {titles[v]}
                </button>
                {mode === "Custom" && (
                  <>
                    <button
                      className="link"
                      aria-label={"Move " + titles[v] + " first"}
                      disabled={!i}
                      onClick={() => update([v, ...links.filter((x) => x !== v)])}
                    >
                      ↑
                    </button>
                    <button
                      className="link"
                      aria-label={"Unpin " + titles[v]}
                      onClick={() => update(links.filter((x) => x !== v))}
                    >
                      ×
                    </button>
                  </>
                )}
              </span>
            ))}
            {mode === "Custom" && (
              <select
                className="input"
                aria-label="Pin destination"
                value=""
                onChange={(e) => update([...links, e.target.value as WorkspaceView])}
              >
                <option value="">Pin destination…</option>
                {views
                  .filter((v) => !links.includes(v))
                  .map((v) => (
                    <option key={v} value={v}>
                      {titles[v]}
                    </option>
                  ))}
              </select>
            )}
          </div>
          {dev && (
            <div className="row">
              {projects.map((p) => (
                <button key={p.id} className="link" onClick={() => actions.projects(p.id)}>
                  {p.name} · {p.activeStage} {p.checks && " · " + p.checks}
                </button>
              ))}
              {jobs && !!stars.length && <span>Watched failures in Overview · {watched.length}</span>}
              {jobs &&
                watched.map((r) => (
                  <button
                    className="link"
                    key={r.runId}
                    onClick={() =>
                      actions.openResource({
                        kind: "run",
                        profile,
                        user: caps!.user,
                        workspaceId: caps!.workspaceId,
                        id: r.runId,
                      })
                    }
                  >
                    {r.name} · {r.runId}
                  </button>
                ))}
            </div>
          )}
          {analyst && (
            <div className="row">
              {data &&
                tables.map((id) => (
                  <button
                    className="link"
                    key={id}
                    onClick={() =>
                      actions.openResource({
                        kind: "table",
                        profile,
                        user: caps!.user,
                        workspaceId: caps!.workspaceId,
                        id,
                      })
                    }
                  >
                    ★ {id}
                  </button>
                ))}
              {sql &&
                files.map((f) => (
                  <button className="link" key={f.path} onClick={() => actions.sql(f)}>
                    {f.name} · {relativeTime(f.modified)}
                  </button>
                ))}
              {sql && enabled("A3") && enabled("A2") && (
                <>
                  <button className="link" onClick={() => actions.workbook?.("")}>
                    Open workbooks
                  </button>
                  {books.map((path) => (
                    <button key={path} title={path} className="link" onClick={() => actions.workbook?.(path)}>
                      Workbook · {path.split(/[\\/]/).pop()}
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
          {admin && ops && (
            <div className="row">
              <span>
                {summary && sameIdentity(summary, caps)
                  ? summary.covered +
                    " / " +
                    summary.selected +
                    " fully covered · " +
                    (summary.failed ?? "Unknown") +
                    " failed runs · " +
                    relativeTime(summary.at)
                  : "Open Operations to select a reporting scope."}
              </span>
              {enabled("X2") && (
                <button className="link" onClick={actions.operations}>
                  {incidentCount} open incidents
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
