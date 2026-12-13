import { useEffect, useRef, useState } from "react";
import { NotebookService } from "../../bindings/dbx-desktop";
import type { Variable } from "../../bindings/dbx-desktop/internal/pykernel/models";
import { useAllCapabilities } from "../access/useCapabilities";
import { errorText } from "../lib";
import type { CellRunState } from "./CellOutput";
import type { Cell } from "./format";
import { outline } from "./outline";

export function Outline({
  profile,
  path,
  cells,
  runs,
  onSelect,
  session,
}: {
  profile: string;
  path: string;
  cells: Cell[];
  runs: Record<string, CellRunState>;
  onSelect: (id: string) => void;
  session?: string;
}) {
  const caps = useAllCapabilities()[profile]?.caps;
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState(false);
  const [snapshot, setSnapshot] = useState<Variable[]>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const pending = useRef<ReturnType<typeof NotebookService.InspectSession>>();
  useEffect(
    () => () => {
      void pending.current?.cancel();
      pending.current = undefined;
    },
    [],
  );
  const inspect = async () => {
    if (!caps?.user || busy) return;
    const call = NotebookService.InspectSession(profile, caps.user, caps.workspaceId, path);
    pending.current = call;
    setBusy(true);
    setSnapshot(undefined);
    setMessage("");
    try {
      const vars = await call;
      if (pending.current === call) setSnapshot(vars ?? []);
    } catch (e) {
      if (pending.current === call) setMessage(errorText(e));
    } finally {
      if (pending.current === call) setBusy(false);
    }
  };
  const items = cells.map((cell, i) => ({ id: cell.id, i, ...outline(cell), out: runs[cell.id]?.result?.output }));
  const failed = items.filter((x) => ["failed", "error"].includes(x.out?.status ?? "")).length;
  if (sort) items.sort((a, b) => (b.out?.durationMs ?? 0) - (a.out?.durationMs ?? 0));
  return (
    <div className="side-body nb-outline">
      <input
        className="input"
        type="search"
        placeholder="Heading, language or symbol"
        aria-label="Filter outline"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <p>
        {items.filter((x) => x.out).length} run · {failed} failed
      </p>
      <label>
        <input type="checkbox" checked={sort} onChange={(e) => setSort(e.target.checked)} /> Longest first
      </label>
      {items
        .filter((x) => [x.title, x.language, ...x.symbols].join(" ").toLowerCase().includes(filter.toLowerCase()))
        .map((x) => (
          <button className="nb-outline-entry" key={x.id} onClick={() => onSelect(x.id)}>
            <b>
              {x.i + 1}. {x.title}
            </b>
            <br />
            <span className="muted">{[x.language, ...x.symbols.filter((s) => s !== x.title)].join(" · ")}</span>
            {x.out && (
              <div className={["failed", "error"].includes(x.out.status) ? "bad-text" : "muted"}>
                {x.out.status} · {x.out.durationMs} ms
              </div>
            )}
          </button>
        ))}
      <h3>Session inspector</h3>
      {session !== "serverless" ? (
        <p className="muted">Requires an active serverless Python session.</p>
      ) : (
        <>
          <p className="muted">Names, types and local DataFrame schemas only. No rows are fetched.</p>
          <button className="btn small" disabled={busy || !caps?.user || !!caps.authError} onClick={inspect}>
            {busy ? "Inspecting…" : "Inspect variables"}
          </button>
          {message && <p role="alert">{message}</p>}
          {snapshot && <p>{snapshot.length} variables · up to 500 variables and 100 fields each</p>}
          {snapshot?.map((v, i) => (
            <div className="nb-outline-entry" key={i}>
              {v.name} · {v.type}
              {!!v.schema?.length && (
                <details>
                  <summary>Schema</summary>
                  {v.schema.map((f, j) => (
                    <div key={j}>{f}</div>
                  ))}
                </details>
              )}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
