import { useState } from "react";
import { relativeTime } from "../lib";
import type { CapabilityState } from "./useCapabilities";

const levelText: Record<string, string> = { yes: "Readable", no: "No access", unknown: "Not sure" };

/**
 * Summarizes what the user can do in this workspace and why anything is
 * hidden, so a missing tab is never a mystery.
 */
export function AccessCard(props: { state: CapabilityState }) {
  const { caps, loading, error, recheck } = props.state;
  const [details, setDetails] = useState(false);

  if (!caps) {
    return (
      <section className="card" aria-labelledby="access-h">
        <div className="card-head">
          <h2 id="access-h">Your access</h2>
        </div>
        <div className="empty">{error || (loading ? "Checking what you can use…" : " ")}</div>
      </section>
    );
  }
  if (caps.authError) return null;

  const features = (caps.features ?? []).filter((f) => f.id !== "insights");
  const hidden = features.filter((f) => !f.available).length;

  return (
    <section className="card access-card" aria-labelledby="access-h">
      <div className="card-head">
        <h2 id="access-h">Your access</h2>
        <div className="row">
          {caps.admin && <span className="badge warn">Workspace admin</span>}
          <span className={hidden ? "badge" : "badge ok"}>
            {hidden ? `${hidden} hidden` : "Everything available"}
          </span>
        </div>
      </div>
      <ul className="list access-list">
        {features.map((f) => (
          <li key={f.id}>
            <span className={f.available ? "access-mark ok" : "access-mark"} aria-hidden="true">
              {f.available ? "✓" : "–"}
            </span>
            <div className="grow">
              <div className="title">
                {f.id.startsWith("insights.") ? `Insights: ${f.label}` : f.label}
                <span className="visually-hidden">{f.available ? ", available" : ", hidden"}</span>
              </div>
              {f.reason && (
                <div className="sub wrap" title={f.reason}>
                  {f.reason}
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
      {details && (
        <div className="card-body access-details">
          <div className="access-facts">
            <div>
              <span className="muted">Signed in as</span> {caps.user}
            </div>
            {caps.workspaceId && (
              <div>
                <span className="muted">Workspace ID</span> <span className="mono">{caps.workspaceId}</span>
              </div>
            )}
            <div>
              <span className="muted">Unity Catalog</span>{" "}
              {caps.unityCatalog === "yes" ? "Enabled" : caps.unityCatalog === "no" ? "Not enabled" : "Not sure"}
            </div>
            <div>
              <span className="muted">SQL warehouses you can see</span>{" "}
              {caps.warehouses < 0 ? "Could not list" : caps.warehouses}
            </div>
            {(caps.groups ?? []).length > 0 && (
              <div>
                <span className="muted">Groups</span> {(caps.groups ?? []).join(", ")}
              </div>
            )}
          </div>
          <table className="access-tables">
            <caption className="muted">System tables</caption>
            <tbody>
              {(caps.systemTables ?? []).map((t) => (
                <tr key={t.name}>
                  <td className="mono">{t.name}</td>
                  <td className={t.access === "yes" ? "ok-text" : t.access === "no" ? "muted" : ""}>
                    {levelText[t.access] ?? t.access}
                  </td>
                  <td className="muted">{t.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="card-body access-foot">
        <span className="muted">Checked {relativeTime(caps.checkedAt)}</span>
        <div className="row">
          <button className="btn small" onClick={() => setDetails((d) => !d)} aria-expanded={details}>
            {details ? "Hide details" : "Details"}
          </button>
          <button className="btn small" onClick={recheck} disabled={loading}>
            {loading ? "Checking…" : "Check again"}
          </button>
        </div>
      </div>
    </section>
  );
}
