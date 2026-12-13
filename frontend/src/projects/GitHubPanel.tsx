import { useCallback, useEffect, useRef, useState } from "react";
import { GitService, type GitFolderSyncResult } from "../../bindings/dbx-desktop";
import type {
  BranchInfo,
  PRSummary,
  RepoStatus,
  ToolStatus,
  WorkflowRun,
} from "../../bindings/dbx-desktop/internal/gitcli/models";
import type { StageConfig } from "../../bindings/dbx-desktop/internal/projects/models";
import { errorText, openExternal } from "../lib";
import { enabled } from "../shared/features";
import { CellDiff } from "./ProjectTools";
import { parseUnifiedDiff } from "./model";

export function GitHubPanel(props: {
  projectId: string;
  mode: "git" | "ci";
  activeStage?: StageConfig;
  defaultBranch: string;
  hasWorkflow: boolean;
  onOpenWorkflowConfig: () => void;
  onPromotePR: () => void;
  onRepoChanged: () => void;
}) {
  const { projectId, mode } = props;
  const [tools, setTools] = useState<ToolStatus | null>(null);
  const [status, setStatus] = useState<RepoStatus | null>(null);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [prs, setPrs] = useState<PRSummary[]>([]);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [gitFolder, setGitFolder] = useState<GitFolderSyncResult | null>(null);

  const [selectedFile, setSelectedFile] = useState<{ path: string; staged: boolean } | null>(null);
  const [diffText, setDiffText] = useState("");
  const [commitMsg, setCommitMsg] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [showNewBranch, setShowNewBranch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const refreshGit = useCallback(async () => {
    if (!projectId) return;
    setErr("");
    try {
      const [t, st] = await Promise.all([
        GitService.ToolStatus(projectId),
        GitService.Status(projectId),
      ]);
      setTools(t);
      setStatus(st);
      if (st.isRepo) {
        const b = await GitService.Branches(projectId).catch(() => []);
        setBranches(b ?? []);
      } else {
        setBranches([]);
      }
      if (props.activeStage?.gitFolderPath) {
        GitService.InspectOrSyncGitFolder(projectId, props.activeStage.name, false)
          .then(setGitFolder)
          .catch(() => setGitFolder(null));
      } else {
        setGitFolder(null);
      }
    } catch (e) {
      setErr(errorText(e));
    }
  }, [projectId, props.activeStage?.name, props.activeStage?.gitFolderPath]);

  const refreshCI = useCallback(async () => {
    if (!projectId) return;
    setErr("");
    try {
      const [prList, runList] = await Promise.all([
        GitService.ListPRs(projectId).catch(() => []),
        GitService.ListWorkflowRuns(projectId).catch(() => []),
      ]);
      setPrs(prList ?? []);
      setRuns(runList ?? []);
    } catch (e) {
      setErr(errorText(e));
    }
  }, [projectId]);

  useEffect(() => {
    refreshGit();
  }, [refreshGit]);

  useEffect(() => {
    if (mode === "ci" && status?.isRepo) {
      refreshCI();
    }
  }, [mode, status?.isRepo, refreshCI]);

  const diffRequest = useRef(0);
  useEffect(() => {
    diffRequest.current++;
    setSelectedFile(null);
    setDiffText("");
  }, [projectId]);
  const loadDiff = async (path: string, staged: boolean) => {
    const generation = ++diffRequest.current;
    setDiffText("");
    setSelectedFile({ path, staged });
    try {
      const d = await GitService.Diff(projectId, path, staged);
      if (generation===diffRequest.current) setDiffText(d || "(no diff output)");
    } catch (e) {
      if (generation===diffRequest.current) setDiffText(errorText(e));
    }
  };

  const act = async (fn: () => Promise<unknown>, successNote?: string) => {
    setBusy(true);
    setErr("");
    setMsg("");
    try {
      await fn();
      if (successNote) setMsg(successNote);
      await refreshGit();
      if (mode === "ci") await refreshCI();
      props.onRepoChanged();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!status) {
    return <div className="muted" style={{ padding: 8, fontSize: 12 }}>Checking Git status…</div>;
  }

  if (!status.isRepo) {
    return (
      <div className="proj-git-section">
        <div style={{ fontWeight: 600, fontSize: 13 }}>Not a Git repository yet</div>
        <p className="muted" style={{ fontSize: 12 }}>
          Initialize Git to track notebooks, SQL, and Lakeflow definitions, and unlock GitHub Enterprise / GitHub Actions stage-gated promotions.
        </p>
        <button
          type="button"
          className="btn small primary"
          disabled={busy || !tools?.gitFound}
          onClick={() => act(() => GitService.InitRepo(projectId, props.defaultBranch || "main"), "Initialized Git repo")}
        >
          Initialize Git ({props.defaultBranch || "main"})
        </button>
        {!tools?.gitFound && (
          <div className="muted" style={{ fontSize: 11 }}>Install `git` on this machine to enable source control.</div>
        )}
      </div>
    );
  }

  if (mode === "ci") {
    const remote = status.remote;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="proj-git-section">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong style={{ fontSize: 12 }}>GitHub / Enterprise CI</strong>
            <button type="button" className="btn small" disabled={busy} onClick={() => refreshCI()}>
              Refresh
            </button>
          </div>
          {remote.host ? (
            <div className="muted" style={{ fontSize: 11 }}>
              <span className="mono">{remote.host}</span>
              {remote.isEnterprise && <span className="badge" style={{ marginLeft: 6 }}>GHE</span>}
              {remote.owner && remote.repo && (
                <div>
                  {remote.owner}/{remote.repo}
                </div>
              )}
            </div>
          ) : (
            <div className="muted" style={{ fontSize: 11 }}>
              No Git remote configured yet. Add an `origin` remote pointing to GitHub or GitHub Enterprise.
            </div>
          )}

          <div className="muted" style={{ fontSize: 11 }}>
            {tools?.ghFound
              ? tools.ghAuthenticated
                ? `gh CLI signed in${tools.ghUser ? ` as ${tools.ghUser}` : ""}`
                : `gh CLI found (${tools.ghVersion}) — run "gh auth login --hostname ${remote.host || "github.com"}" for live PR & Actions sync`
              : "Install GitHub CLI (gh) for live PR & Actions status (browser PR fallback still works)."}
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button type="button" className="btn small primary" onClick={props.onPromotePR}>
              Promote via PR
            </button>
            <button type="button" className="btn small" onClick={props.onOpenWorkflowConfig}>
              {props.hasWorkflow ? "Edit Actions YAML" : "Generate Actions YAML"}
            </button>
            {remote.webUrl && (
              <button type="button" className="btn small" onClick={() => openExternal(remote.webUrl + "/actions")}>
                Open Actions ↗
              </button>
            )}
          </div>
        </div>

        {err && <div className="notice error" style={{ fontSize: 11 }}>{err}</div>}
        {msg && <div className="muted" style={{ fontSize: 11 }}>{msg}</div>}

        <div className="proj-git-section">
          <strong style={{ fontSize: 12 }}>Workflow Runs & Stage Gates ({runs.length})</strong>
          {runs.length === 0 ? (
            <div className="muted" style={{ fontSize: 12 }}>
              {tools?.ghAuthenticated
                ? "No recent GitHub Actions workflow runs."
                : "Sign in with gh CLI to view live Actions runs and approval gates."}
            </div>
          ) : (
            runs.map((r) => (
              <div key={r.id} className={`proj-ci-card${r.waitingApproval ? " waiting" : ""}`}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                  <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {r.workflowName || r.name}
                  </strong>
                  <span className="mono" style={{ fontSize: 11 }}>
                    {r.waitingApproval ? "APPROVAL NEEDED" : r.conclusion || r.status}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: 11 }}>
                  {r.branch} · {r.headSha} · {r.event}
                </div>
                {r.url && (
                  <div>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => openExternal(r.url)}
                    >
                      {r.waitingApproval ? "Review & Approve in GitHub ↗" : "View run ↗"}
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
          {tools?.ghAuthenticated && props.hasWorkflow && props.activeStage && (
            <button
              type="button"
              className="btn small"
              disabled={busy}
              onClick={() =>
                act(
                  () =>
                    GitService.TriggerWorkflow(
                      projectId,
                      "databricks-deploy.yml",
                      status.branch,
                      props.activeStage!.target || props.activeStage!.name,
                    ),
                  `Dispatched workflow for ${props.activeStage!.label}`,
                )
              }
            >
              Dispatch Actions ({props.activeStage.target})
            </button>
          )}
        </div>

        <div className="proj-git-section">
          <strong style={{ fontSize: 12 }}>Open Pull Requests ({prs.length})</strong>
          {prs.length === 0 ? (
            <div className="muted" style={{ fontSize: 12 }}>No open pull requests.</div>
          ) : (
            prs.map((pr) => (
              <div key={pr.number} className="proj-ci-card">
                <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                  <strong>#{pr.number} {pr.title}</strong>
                </div>
                <div className="muted" style={{ fontSize: 11 }}>
                  {pr.headRef} → {pr.baseRef}
                  {pr.reviewDecision ? ` · ${pr.reviewDecision}` : ""}
                </div>
                {pr.url && (
                  <div>
                    <button type="button" className="btn small" onClick={() => openExternal(pr.url)}>
                      Open PR ↗
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  // Source Control ("git") mode
  const stagedFiles = (status.changes ?? []).filter((c) => c.staged);
  const unstagedFiles = (status.changes ?? []).filter((c) => !c.staged || c.workTreeStatus !== ".");
  const diffLines = parseUnifiedDiff(diffText);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="proj-git-section">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
          <select
            className="proj-profile-select"
            style={{ flex: 1, maxWidth: "none" }}
            value={status.branch}
            disabled={busy}
            onChange={(e) => act(() => GitService.CheckoutBranch(projectId, e.target.value, false))}
          >
            {branches.map((b) => (
              <option key={b.name} value={b.name}>
                ⎇ {b.name}
              </option>
            ))}
            {!branches.some((b) => b.name === status.branch) && (
              <option value={status.branch}>⎇ {status.branch}</option>
            )}
          </select>
          <button type="button" className="btn small" onClick={() => setShowNewBranch((v) => !v)}>
            ＋
          </button>
          <button type="button" className="btn small" disabled={busy} onClick={() => refreshGit()}>
            ↻
          </button>
        </div>

        {showNewBranch && (
          <div style={{ display: "flex", gap: 4 }}>
            <input
              style={{ flex: 1, fontSize: 12, padding: "4px 6px", border: "1px solid var(--border)", borderRadius: 5, background: "var(--surface-2)" }}
              value={newBranch}
              onChange={(e) => setNewBranch(e.target.value)}
              placeholder="feature/my-pipeline"
            />
            <button
              type="button"
              className="btn small primary"
              disabled={!newBranch.trim() || busy}
              onClick={() => {
                const name = newBranch.trim();
                setNewBranch("");
                setShowNewBranch(false);
                act(() => GitService.CheckoutBranch(projectId, name, true), `Switched to ${name}`);
              }}
            >
              Create
            </button>
          </div>
        )}

        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn small"
            disabled={busy || !status.remote.url}
            onClick={() => act(() => GitService.Pull(projectId), "Pulled latest changes")}
          >
            ↓ Pull {status.behind > 0 ? `(${status.behind})` : ""}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={busy || !status.remote.url}
            onClick={() => act(() => GitService.Push(projectId, !status.upstream), "Pushed to remote")}
          >
            ↑ Push {status.ahead > 0 ? `(${status.ahead})` : ""}
          </button>
        </div>
      </div>

      {gitFolder && props.activeStage?.gitFolderPath && (
        <div className="proj-ci-card">
          <div style={{ fontWeight: 600, fontSize: 11 }}>Databricks Git Folder ({props.activeStage.label})</div>
          <div className="muted mono" style={{ fontSize: 11 }}>{props.activeStage.gitFolderPath}</div>
          <div style={{ fontSize: 11 }}>
            {gitFolder.found
              ? gitFolder.drifted
                ? `Drifted: workspace on ${gitFolder.workspaceBranch}, local on ${gitFolder.localBranch}`
                : `In sync on branch ${gitFolder.workspaceBranch}`
              : gitFolder.message}
          </div>
          {gitFolder.found && (
            <button
              type="button"
              className="btn small"
              disabled={busy}
              onClick={() =>
                act(
                  async () => {
                    const r = await GitService.InspectOrSyncGitFolder(projectId, props.activeStage!.name, true);
                    setGitFolder(r);
                  },
                  "Updated Databricks Git Folder",
                )
              }
            >
              Sync Git Folder to {status.branch}
            </button>
          )}
        </div>
      )}

      {err && <div className="notice error" style={{ fontSize: 11 }}>{err}</div>}
      {msg && <div className="muted" style={{ fontSize: 11 }}>{msg}</div>}

      <div className="proj-git-section">
        <textarea
          rows={2}
          style={{
            width: "100%",
            padding: "6px 8px",
            borderRadius: 6,
            border: "1px solid var(--border)",
            background: "var(--surface-2)",
            color: "var(--text)",
            fontSize: 12,
            resize: "vertical",
          }}
          placeholder="Commit message…"
          value={commitMsg}
          onChange={(e) => setCommitMsg(e.target.value)}
        />
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className="btn small"
            disabled={busy || (status.changes?.length ?? 0) === 0}
            onClick={() => act(() => GitService.Stage(projectId, []))}
          >
            Stage all
          </button>
          <button
            type="button"
            className="btn small primary"
            style={{ flex: 1 }}
            disabled={busy || !commitMsg.trim() || stagedFiles.length === 0}
            onClick={() => {
              const m = commitMsg.trim();
              setCommitMsg("");
              act(() => GitService.Commit(projectId, m), "Committed changes");
            }}
          >
            Commit ({stagedFiles.length})
          </button>
        </div>
      </div>

      {stagedFiles.length > 0 && (
        <div className="proj-git-section">
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, fontWeight: 600 }}>
            <span>Staged ({stagedFiles.length})</span>
            <button
              type="button"
              className="exp-inline-link"
              onClick={() => act(() => GitService.Unstage(projectId, []))}
            >
              Unstage all
            </button>
          </div>
          {stagedFiles.map((f) => (
            <div
              key={`s:${f.path}`}
              className={`proj-git-file${selectedFile?.path === f.path && selectedFile.staged ? " selected" : ""}`}
              onClick={() => loadDiff(f.path, true)}
            >
              <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{f.path}</span>
              <button
                type="button"
                className="btn small"
                onClick={(e) => {
                  e.stopPropagation();
                  act(() => GitService.Unstage(projectId, [f.path]));
                }}
              >
                −
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="proj-git-section">
        <div style={{ fontSize: 11, fontWeight: 600 }}>Changes ({unstagedFiles.length})</div>
        {unstagedFiles.length === 0 ? (
          <div className="muted" style={{ fontSize: 12 }}>Working tree clean.</div>
        ) : (
          unstagedFiles.map((f) => (
            <div
              key={`u:${f.path}`}
              className={`proj-git-file${selectedFile?.path === f.path && !selectedFile.staged ? " selected" : ""}`}
              onClick={() => loadDiff(f.path, false)}
            >
              <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                {f.path}
              </span>
              <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                <span className="muted" style={{ fontSize: 10 }}>{f.statusLabel}</span>
                <button
                  type="button"
                  className="btn small"
                  onClick={(e) => {
                    e.stopPropagation();
                    act(() => GitService.Stage(projectId, [f.path]));
                  }}
                >
                  ＋
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {selectedFile && diffLines.length > 0 && (
        <div className="proj-git-section">
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
            <strong className="mono">{selectedFile.path}</strong>
            <button type="button" className="exp-inline-link" onClick={() => setSelectedFile(null)}>
              Close diff
            </button>
          </div>
          {enabled("D4") && selectedFile.path.endsWith(".py") && <CellDiff key={JSON.stringify([projectId,selectedFile])} projectId={projectId} {...selectedFile}/>}
          <div className="proj-diff-box">
            {diffLines.map((l, idx) => (
              <div key={idx} className={`proj-diff-line ${l.kind}`}>
                {l.text || " "}
              </div>
            ))}
          </div>
        </div>
      )}

      {(status.recentCommits?.length ?? 0) > 0 && (
        <div className="proj-git-section">
          <div style={{ fontSize: 11, fontWeight: 600 }}>Recent commits</div>
          {(status.recentCommits ?? []).slice(0, 6).map((c) => (
            <div key={c.hash} style={{ fontSize: 11 }}>
              <span className="mono muted">{c.shortHash}</span> {c.subject}{" "}
              <span className="muted">({c.relativeDate})</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
