import { useEffect, useRef, useState } from "react";
import { WorkspaceService } from "../../bindings/dbx-desktop";
import type { GrantReport, Identity, Location } from "../../bindings/dbx-desktop/internal/discovery/models";
import { errorText } from "../lib";
import { fullName } from "./search";

type Side = { identity: Identity; location: Location };
export function GrantComparison(props: { left: Side; right: Side }) {
  return <Compare key={JSON.stringify(props)} {...props} />;
}
function Compare({ left, right }: { left: Side; right: Side }) {
  const [reports, setReports] = useState<(GrantReport | string)[]>([]);
  const [loading, setLoading] = useState(false);
  const requests = useRef<ReturnType<typeof WorkspaceService.VisibleGrants>[]>([]);
  useEffect(
    () => () => {
      for (const r of requests.current) void r.cancel();
      requests.current = [];
    },
    [],
  );
  const sides = [left, right];
  async function load() {
    setReports([]);
    setLoading(true);
    const calls = sides.map((s) => WorkspaceService.VisibleGrants(s.identity, s.location));
    requests.current = calls;
    const next = await Promise.all(calls.map((p) => p.catch(errorText)));
    if (requests.current === calls) {
      setReports(next);
      setLoading(false);
    }
  }
  const entries = reports.map((r) => (typeof r === "string" ? undefined : r.scopes?.[2]));
  const grants = entries.map(
    (entry) =>
      new Set(
        entry?.grants?.map(
          (g) =>
            (g.principal || "Unresolved") +
            " · " +
            g.privilege +
            " · " +
            (g.inheritedFrom ? "Inherited from " + g.inheritedFrom : "Direct"),
        ),
      ),
  );
  const rows = [...new Set(grants.flatMap((s) => [...s]))].sort();
  return (
    <section className="card card-body">
      <button type="button" className="btn small" disabled={loading} onClick={load}>
        {loading ? "Checking grants…" : "Compare visible grants"}
      </button>
      {reports.length > 0 && (
        <>
          <p className="muted">
            Unity Catalog · Visible table grants only. Matching names do not verify a shared identity. Unobserved grants
            may be restricted.
          </p>
          {sides.map((s, i) => (
            <p key={i}>
              {i ? "Target" : "Source"} · {s.identity.profile} · {fullName(s.location)} ·{" "}
              {typeof reports[i] === "string"
                ? reports[i]
                : entries[i]?.authoritative
                  ? "All grant pages"
                  : "Partial coverage"}
            </p>
          ))}
          <div className="data-scroll">
            <table className="data-columns">
              <thead>
                <tr>
                  <th>Grant</th>
                  <th>Source</th>
                  <th>Target</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r}>
                    <td>{r}</td>
                    {grants.map((g, i) => (
                      <td key={i}>{g.has(r) ? "Visible" : entries[i]?.authoritative ? "Absent" : "Unknown"}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!rows.length && <p>No visible grants returned.</p>}
        </>
      )}
    </section>
  );
}
