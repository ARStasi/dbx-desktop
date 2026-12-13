import { useEffect, useRef, useState } from "react";
import {
  ProjectService,
  WorkspaceService,
  SQLService,
  type Workspace,
  type ProjectDetail,
} from "../../bindings/dbx-desktop";
import type { Identity, Location } from "../../bindings/dbx-desktop/internal/discovery/models";
import { useAllCapabilities, loadCapabilities } from "../access/useCapabilities";
import { connectWorkspace, useConnections } from "../workspaces/connectionStore";
import { Modal } from "../dialogs";
import { errorText, openExternal } from "../lib";
import { enabled } from "../shared/features";
import { aggregateSQL, compareFields, redactedDiff, tableFields, type Snapshot } from "./drift";
import { GrantComparison } from "../data/GrantComparison";

type Mapping = {
  stage: string;
  catalog: string;
  schema: string;
  resource: string;
  root: string;
  key: string;
  warehouse: string;
};
type Side = { map: Mapping; ws?: Workspace; identity: Identity; location: Location; valid: boolean };
type Kind = "table" | "notebook" | "job" | "pipeline" | "secrets";
const resources: Record<Kind, string> = {
  table: "Table name",
  notebook: "Workspace path",
  job: "Job ID",
  pipeline: "Pipeline ID",
  secrets: "Required references",
};
const view: Record<Kind, string> = {
  table: "data",
  notebook: "notebooks",
  job: "jobs",
  pipeline: "jobs",
  secrets: "secrets",
};
const empty = { fields: {}, fetchedAt: 0 };

export function CompareDialog({
  detail,
  workspaces,
  active,
  onClose,
}: {
  detail: ProjectDetail;
  workspaces: Workspace[];
  active: string;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<Kind>("table");
  const caps = useAllCapabilities(),
    connections = useConnections();
  const stages = detail.pipeline.stages ?? [];
  const initial = (name: string): Mapping => {
    const s = stages.find((s) => s.name === name);
    return {
      stage: name,
      catalog: s?.variables?.catalog || s?.catalog || "",
      schema: s?.variables?.schema || s?.schema || "",
      resource: "",
      root: s?.gitFolderPath ?? "",
      key: "",
      warehouse: s?.variables?.warehouse_id || s?.warehouseId || "",
    };
  };
  const [maps, setMaps] = useState([initial(active), initial(stages.find((s) => s.name !== active)?.name ?? "")]);
  const [bundle, setBundle] = useState("");
  const [note, setNote] = useState("");
  const projectId = detail.entry.id;
  const sides: Side[] = maps.map((map) => {
    const profile = detail.stageProfiles?.[map.stage] ?? "";
    const c = caps[profile]?.caps,
      conn = connections[profile];
    const ws = workspaces.find((w) => w.profile.name === profile && !w.meta.hidden && !w.profile.isAccount);
    const s = stages.find((st) => st.name === map.stage);
    const identity = { profile, user: c?.user ?? "", workspaceId: c?.workspaceId ?? "" };
    const host = (s: string) =>
      s
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/\/$/, "");
    const valid =
      !!ws &&
      !!identity.workspaceId &&
      !!identity.user &&
      !c?.authError &&
      conn?.status === "connected" &&
      conn.user === identity.user &&
      !ws.meta.visibility?.hiddenViews?.includes(view[kind]) &&
      (!s?.host || host(s.host) === host(ws.profile.host));
    return {
      map,
      ws,
      identity,
      valid,
      location: { catalog: map.catalog, schema: map.schema, table: map.resource },
    };
  });
  const prefs = "dbx.compare." + JSON.stringify([projectId, kind, maps.map((m) => m.stage), bundle]);
  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(prefs) ?? "null");
      if (
        !Array.isArray(saved) ||
        saved.length !== 2 ||
        !saved.every(
          (m, i) => m.stage === maps[i].stage && Object.keys(initial("")).every((k) => typeof m[k] === "string"),
        )
      )
        throw Error();
      setMaps(saved);
      setNote("Loaded local mapping.");
    } catch {
      setNote("No saved mapping for this direction and key.");
    }
  }
  return (
    <Modal title="Compare stages" onClose={onClose}>
      <div className="dialog-body project-tools">
        <div className="row">
          <select
            className="input"
            aria-label="Resource type"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as Kind);
              setBundle("");
              setMaps(maps.map((m) => ({ ...m, resource: "" })));
            }}
          >
            {Object.keys(resources).map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
          <button className="btn" onClick={() => setMaps([...maps].reverse())}>
            Swap sides
          </button>
        </div>
        {(kind === "job" || kind === "pipeline") && (
          <label className="proj-field">
            Bundle key (explicit ID mapping)
            <select
              value={bundle}
              onChange={(e) => {
                setBundle(e.target.value);
                setMaps(maps.map((m) => ({ ...m, resource: "" })));
              }}
            >
              <option value="">Independent resources</option>
              {((kind === "job" ? detail.resources.jobs : detail.resources.pipelines) ?? []).map((r, i) => (
                <option key={i} value={r.filePath + "#" + r.key}>
                  {r.key} · {r.filePath}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="compare-pair">
          {sides.map(({ map, ws, identity, valid }, i) => {
            const set = (patch: Partial<Mapping>) => setMaps(maps.map((m, j) => (i === j ? { ...m, ...patch } : m)));
            const input = (name: keyof Mapping, label: string) => (
              <label className="proj-field">
                {label}
                <input value={map[name]} onChange={(e) => set({ [name]: e.target.value })} />
              </label>
            );
            return (
              <div className="card card-body" key={i}>
                <label className="proj-field">
                  {i ? "Target" : "Source"}
                  <select value={map.stage} onChange={(e) => set(initial(e.target.value))}>
                    <option value="">Choose…</option>
                    {stages.map((s) => (
                      <option key={s.name} value={s.name}>
                        {s.label} · {detail.stageProfiles?.[s.name] || "unbound"}
                      </option>
                    ))}
                  </select>
                </label>
                <p>
                  {identity.profile} · {identity.user || "Unverified"} · {identity.workspaceId || "No workspace ID"}
                  <br />
                  {ws?.profile.host}
                </p>
                {!valid && ws && (
                  <button
                    className="btn small"
                    onClick={async () => {
                      const c = await connectWorkspace(identity.profile, true);
                      if (c.status === "connected")
                        await loadCapabilities(identity.profile, caps[identity.profile]?.loadedEpoch ?? 0, true);
                      else setNote(c.error);
                    }}
                  >
                    Connect and verify
                  </button>
                )}
                {!valid && (
                  <p className="muted">Bind and verify a profile with an accessible view and matching stage host.</p>
                )}
                {kind === "table" ? (
                  <>
                    {input("catalog", "Catalog")}
                    {input("schema", "Schema")}
                  </>
                ) : (
                  kind !== "secrets" && input("root", "Project root path")
                )}
                {kind !== "secrets" && input("resource", resources[kind])}
                {kind === "table" && (
                  <>
                    {input("key", "Optional uniqueness key")}
                    {input("warehouse", "Running warehouse ID for checks")}
                  </>
                )}
              </div>
            );
          })}
        </div>
        <div className="row">
          <button
            className="btn small"
            onClick={() => {
              localStorage.setItem(prefs, JSON.stringify(maps));
              setNote("Mapping saved locally.");
            }}
          >
            Save mapping
          </button>
          <button className="btn small" onClick={load}>
            Load mapping
          </button>
          {note}
        </div>
        <details>
          <summary>Normalization and ignored fields</summary>
          <p>
            Compare explicit IDs, never names. Mapped root paths are relative. Task dependencies are sorted. Tables
            compare column position, type and nullability. Job and pipeline compute compares selected settings. Python
            notebooks compare source cells. Unknown access never establishes absence.
          </p>
          <p>
            Ignored fields include hosts, workspace-specific IDs, deployment timestamps, outputs, parameters,
            environment variables and secret values. Required secrets use metadata only.
          </p>
        </details>
        <Pair
          key={JSON.stringify([
            sides.map((s) => [
              s.identity,
              s.valid,
              s.map,
              s.ws?.meta.visibility,
              caps[s.identity.profile]?.caps?.checkedAt,
            ]),
            kind,
            bundle,
          ])}
          sides={sides}
          projectId={projectId}
          kind={kind}
        />
      </div>
      <div className="dialog-foot">
        <button className="btn" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}

function Pair({ sides, projectId, kind }: { sides: Side[]; projectId: string; kind: Kind }) {
  const [result, setResult] = useState<Snapshot[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<Array<{ cancel: () => unknown }>>([]);
  useEffect(
    () => () => {
      for (const c of pending.current) void c.cancel();
    },
    [],
  );
  const compare = async () => {
    setBusy(true);
    setError("");
    setResult(undefined);
    const snapshots = await Promise.all(
      sides.map(async ({ identity, map, location }): Promise<Snapshot> => {
        try {
          if (kind === "table") {
            const req = WorkspaceService.DiscoveryTable(identity, location);
            pending.current.push(req);
            const table = await req;
            if (!table.columns?.length) throw Error("No visible columns.");
            return { fields: tableFields(table), fetchedAt: Date.now() };
          }
          const req = ProjectService.CompareStage({
            projectId,
            stage: map.stage,
            identity,
            kind,
            resource: map.resource,
            root: map.root,
          });
          pending.current.push(req);
          const snapshot = await req;
          return {
            ...snapshot,
            fields: Object.fromEntries(
              Object.entries(snapshot.fields ?? {}).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            ),
          };
        } catch (e) {
          return { ...empty, error: errorText(e) };
        }
      }),
    );
    pending.current = [];
    setResult(snapshots);
    setBusy(false);
  };
  const rows = result ? compareFields(result[0], result[1]) : [];
  const exportDiff = async () => {
    try {
      await SQLService.SaveTextFile(
        "stage-diff.csv",
        "item,status,risk\r\n" +
          JSON.parse(redactedDiff(kind, rows))
            .changes.map((x: { item: number; status: string; risk?: string }) =>
              [x.item, x.status, x.risk ?? ""].join(","),
            )
            .join("\r\n"),
      );
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <>
      <div className="row">
        <button
          className="btn primary"
          disabled={
            busy ||
            sides.some((s) => !s.valid || (kind !== "secrets" && !s.map.resource)) ||
            sides[0].map.stage === sides[1].map.stage
          }
          onClick={compare}
        >
          {busy ? "Comparing…" : "Compare metadata"}
        </button>
        {busy && (
          <button className="btn" onClick={() => pending.current.forEach((c) => void c.cancel())}>
            Cancel
          </button>
        )}
        {rows.length > 0 && (
          <button
            className="btn"
            onClick={exportDiff}
            title="Only item number, classification and risk. No source or names."
          >
            Export redacted CSV
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {result && (
        <>
          <div className="compare-pair">
            {result.map((r, i) => {
              const { ws, location, map } = sides[i];
              const base = ws!.profile.host;
              const uri =
                kind === "table"
                  ? "/explore/data/" +
                    [location.catalog, location.schema, location.table].map(encodeURIComponent).join("/")
                  : kind === "job"
                    ? "/jobs/" + encodeURIComponent(map.resource)
                    : kind === "pipeline"
                      ? "/pipelines/" + encodeURIComponent(map.resource)
                      : kind === "notebook"
                        ? "/#workspace" + map.resource.split("/").map(encodeURIComponent).join("/")
                        : "/";
              return (
                <div key={i}>
                  <button className="link" onClick={() => openExternal(base.replace(/\/$/, "") + uri)}>
                    {i ? "Target" : "Source"} in Databricks ↗
                  </button>
                  <p>{r.error || new Date(r.fetchedAt).toLocaleString()}</p>
                  {!!r.deployedAt && (
                    <p>
                      Last verified deployment · {new Date(r.deployedAt).toLocaleString()} · {r.revision?.slice(0, 12)}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          {rows.length === 0 && <p>No items to compare.</p>}
          {rows.map(({ status, label, left, right, risk }, i) => (
            <details key={i} open={status !== "equal"}>
              <summary>
                <b>
                  {i + 1} · {label}
                </b>{" "}
                · {status} {risk && <span className="badge warn">{risk}</span>}
              </summary>
              <div className="compare-pair">
                <pre>{left ?? "—"}</pre>
                <pre>{right ?? "—"}</pre>
              </div>
            </details>
          ))}
          {kind === "table" && !result.some((r) => r.error) && (
            <>
              <details>
                <summary>Optional aggregate checks · independent approval</summary>
                <p>
                  Full tables, no filters. A pair is incomplete until both sides return a result. Each query stays on
                  its own workspace.
                </p>
                <div className="compare-pair">
                  {sides.map((s, i) => (
                    <Aggregate key={i} side={s} fields={result[i].fields} />
                  ))}
                </div>
              </details>
              {enabled("O4") && <GrantComparison left={sides[0]} right={sides[1]} />}
            </>
          )}
        </>
      )}
    </>
  );
}

function Aggregate({ side, fields }: { side: Side; fields: Record<string, string> }) {
  const [notice, setNotice] = useState("");
  const [running, run] = useState(false);
  const call = useRef<ReturnType<typeof WorkspaceService.RunWorkbook>>();
  useEffect(
    () => () => {
      void call.current?.cancel();
    },
    [],
  );
  const { identity, map, location } = side;
  const sql = aggregateSQL(location, map.key);
  const submit = async () => {
    run(true);
    setNotice("");
    try {
      call.current = WorkspaceService.RunWorkbook({
        identity,
        statement: sql,
        inputs: [],
        warehouse: map.warehouse,
        approved: true,
      });
      const res = await call.current;
      if (res.truncated || res.rows?.length !== 1) throw Error("Incomplete aggregate.");
      setNotice(
        (res.columns ?? []).map((c, i) => c.name + " " + res.rows?.[0]?.[i]).join(" · ") +
          " · " +
          new Date().toISOString(),
      );
    } catch (e) {
      setNotice(errorText(e));
    } finally {
      run(false);
    }
  };
  return (
    <div>
      <p>
        {identity.profile} · {identity.user} · {map.warehouse || "Choose a warehouse"}
      </p>
      <pre>{sql}</pre>
      {running ? (
        <button className="btn small" onClick={() => void call.current?.cancel()}>
          Cancel
        </button>
      ) : (
        <button
          className="btn small"
          disabled={
            !map.warehouse ||
            (!!map.key && !fields["Column / " + map.key]) ||
            side.ws?.meta.visibility?.hiddenViews?.includes("sql")
          }
          onClick={submit}
        >
          Approve and run · billable
        </button>
      )}
      <p role="status">{notice || "Not checked"}</p>
    </div>
  );
}
