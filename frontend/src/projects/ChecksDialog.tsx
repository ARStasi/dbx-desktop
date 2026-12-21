import { useEffect, useState } from "react";
import { ProjectService, type CheckPlan, type ProjectDetail } from "../../bindings/dbx-desktop";
import { connectWorkspace } from "../workspaces/connectionStore";
import { loadCapabilities, useCapabilityRecord } from "../access/useCapabilities";
import { Modal } from "../dialogs";
import { errorText, openExternal } from "../lib";

export function ChecksDialog({
  detail,
  stage,
  profile,
  onClose,
}: {
  detail: ProjectDetail;
  stage: string;
  profile: string;
  onClose: () => void;
}) {
  const [plan, setPlan] = useState<CheckPlan>();
  const [names, setNames] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [typed, setTyped] = useState("");
  const [trusted, setTrusted] = useState(false);
  const [schema, setSchema] = useState(false);
  const [running, setRunning] = useState("");
  const [version, refresh] = useState(0);
  const access = useCapabilityRecord(profile);
  const caps = access?.caps;
  const scope = {
    profile,
    user: caps && !caps.authError ? caps.user : "",
    workspaceId: caps && !caps.authError ? caps.workspaceId : "",
  };
  const id = detail.entry.id;
  useEffect(() => {
    let active = true;
    setTrusted(false);
    setPlan(undefined);
    setTyped("");
    ProjectService.ProjectChecks(id, stage, scope)
      .then((p) => {
        if (!active) return;
        setPlan(p);
        setNames(
          p.missing?.length
            ? p.missing
            : p.target.required?.length
              ? p.target.required
              : (p.checks ?? []).filter((c) => !c.name.startsWith("pytest:")).map((c) => c.name),
        );
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [id, stage, profile, scope.user, scope.workspaceId, version]);
  const run = async () => {
    if (!plan || running) return;
    const runId = crypto.randomUUID();
    setRunning(runId);
    setError("");
    try {
      await ProjectService.RunProjectChecks({
        projectId: id,
        stage,
        scope,
        names,
        digest: plan.target.digest,
        runId,
        confirmed: trusted,
        typedProfile: typed,
        createSchema: schema,
      });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setRunning("");
      refresh((v) => v + 1);
    }
  };
  const history = plan?.history ?? [];
  const deployed = history.find((e) => e.name === "@deploy" && e.status === "passed");
  const failed = (plan?.checks ?? []).filter((c) => {
    const recent = history.find((e) => e.name === c.name);
    return recent && recent.status !== "passed" && recent.status !== "pending";
  });
  return (
    <Modal title={"Tests & history · " + stage} onClose={onClose} locked={!!running}>
      <div className="dialog-body project-tools">
        {error && (
          <div className="notice error" role="alert">
            {error}
          </div>
        )}
        {profile && !scope.workspaceId && (
          <button
            type="button"
            className="btn"
            disabled={!!running || access?.loading}
            onClick={async () => {
              const c = await connectWorkspace(profile, true);
              if (c.status === "connected") {
                await loadCapabilities(profile, access?.loadedEpoch ?? 0, true);
                setError("");
              } else setError(c.error);
            }}
          >
            Connect and verify {profile}
          </button>
        )}
        {!plan && !error && <p>Reading project inputs…</p>}
        {plan && (
          <>
            <div>
              <strong>
                {detail.entry.name} → {plan.target.target} · {profile || "No profile"}
              </strong>
              <p>
                {plan.target.host} {scope.user && "· " + scope.user} {scope.workspaceId && "· " + scope.workspaceId}
              </p>
              <p className="muted">
                Saved inputs {plan.target.digest.slice(0, 12)} · {plan.catalog}.{plan.schema}
              </p>
              <p>
                {plan.target.required?.length
                  ? plan.missing?.length
                    ? "Required checks missing or stale · " + plan.missing.join(", ")
                    : "Local checks passed"
                  : "No deployment gate configured."}
              </p>
              {plan.target.delivery === "pr-gated" && (
                <p>Remote checks are separate. See GitHub Actions for deployment status.</p>
              )}
            </div>
            <p className="muted">
              Declare named checks in .dbx-desktop/tests.json and configure required names in Stages. Tests run against
              saved files.
            </p>
            {!plan.checks?.length && <p>No pytest files or manifest checks found.</p>}
            {plan.checks?.map((c) => {
              const recent = history.find((e) => e.name === c.name);
              return (
                <label key={c.name} className="proj-task-row">
                  <span>
                    <input
                      type="checkbox"
                      disabled={!!running}
                      checked={names.includes(c.name)}
                      onChange={(e) => {
                        setNames(e.target.checked ? [...names, c.name] : names.filter((n) => n !== c.name));
                        setTrusted(false);
                      }}
                    />{" "}
                    <strong>{c.name}</strong> · {c.timeout}s{" "}
                    {recent
                      ? " · " + recent.status + (recent.digest !== plan.target.digest ? " (different inputs)" : "")
                      : ""}
                  </span>
                  <code>
                    {c.kind === "pytest"
                      ? (plan.python || "Python unavailable") +
                        " -m pytest -q -p no:cacheprovider --junitxml=<temporary> -- " +
                        c.path
                      : c.kind === "sql"
                        ? "SQL warehouse " +
                          (plan.warehouse || "not configured") +
                          " · " +
                          c.path +
                          " · " +
                          c.assertion +
                          " " +
                          (c.column || c.expected || "")
                        : "Fresh Python session on " +
                          (plan.cluster || "no configured cluster") +
                          " · " +
                          c.path +
                          " · " +
                          JSON.stringify(c.parameters || {})}
                  </code>
                </label>
              );
            })}
            {failed.length > 0 && (
              <button
                className="btn small"
                disabled={!!running}
                onClick={() => {
                  setNames(failed.map((c) => c.name));
                  setTrusted(false);
                }}
              >
                Select unsuccessful checks
              </button>
            )}
            {!!plan.checks?.length && (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={schema}
                    disabled={!!running || !plan.catalog}
                    onChange={(e) => {
                      setSchema(e.target.checked);
                      setTrusted(false);
                    }}
                  />{" "}
                  Create a temporary schema in {plan.catalog || "the stage catalog"}. Only the verified empty schema
                  will be removed. Isolated runs do not satisfy deployment gates.
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={trusted}
                    disabled={!!running}
                    onChange={(e) => setTrusted(e.target.checked)}
                  />{" "}
                  I trust these files. Run the selected code, including any paid compute, possible compute startup and
                  writes.
                </label>
                {plan.strict && (
                  <label className="proj-field">
                    Type {profile} to confirm
                    <input value={typed} onChange={(e) => setTyped(e.target.value)} />
                  </label>
                )}
              </>
            )}
            <details>
              <summary>
                Stage history · Last deployed {deployed ? new Date(deployed.at).toLocaleString() : "unknown"}
              </summary>
              <p className="muted">Local records only. External history may be incomplete.</p>
              {history.map((e, i) => (
                <div className="proj-task-row" key={i}>
                  <strong>
                    {e.name} · {e.status} {e.cleanup}
                  </strong>
                  <span>
                    {new Date(e.at).toLocaleString()} · {e.delivery} · {e.actor || "Unknown actor"} · {e.profile} ·{" "}
                    {e.digest.slice(0, 12)} · {e.runId}
                  </span>
                  {e.required?.length && <span>Required · {e.required.join(", ")}</span>}
                  {e.link.startsWith("https://") && (
                    <button className="link" onClick={() => openExternal(e.link)}>
                      Open promotion
                    </button>
                  )}
                </div>
              ))}
            </details>
          </>
        )}
      </div>
      <div className="dialog-foot">
        {running ? (
          <button className="btn" onClick={() => ProjectService.CancelBundleRun(running)}>
            Cancel checks
          </button>
        ) : (
          <>
            <button className="btn" onClick={onClose}>
              Close
            </button>
            <button
              className="btn"
              onClick={() => {
                setError("");
                refresh((v) => v + 1);
              }}
            >
              Refresh
            </button>
            <button
              className="btn primary"
              disabled={!plan || !names.length || !trusted || (!!plan.strict && typed !== profile)}
              onClick={run}
            >
              Run selected
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
