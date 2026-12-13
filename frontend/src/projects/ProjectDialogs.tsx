import { useEffect, useState, type FormEvent } from "react";
import { ProjectService, type ProjectSummary, type PromotionPRResult } from "../../bindings/dbx-desktop";
import type { PipelineConfig, StageConfig } from "../../bindings/dbx-desktop/internal/projects/models";
import { enabled } from "../shared/features";
import { Modal } from "../dialogs";
import { errorText, openExternal } from "../lib";
import { STAGE_PRESETS } from "./model";

export function CreateProjectDialog(props: {
  onClose: () => void;
  onCreated: (projectId: string) => void;
}) {
  const [name, setName] = useState("");
  const [parentDir, setParentDir] = useState("");
  const [presetId, setPresetId] = useState(STAGE_PRESETS[0].id);
  const [includeSampleJob, setIncludeSampleJob] = useState(true);
  const [includeSamplePipe, setIncludeSamplePipe] = useState(true);
  const [generateActions, setGenerateActions] = useState(true);
  const [initGit, setInitGit] = useState(true);
  const [authMethod, setAuthMethod] = useState<"oidc" | "sp-secret">("oidc");
  const [runnerLabel, setRunnerLabel] = useState("ubuntu-latest");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    ProjectService.DefaultProjectsDir()
      .then((d) => setParentDir(d))
      .catch(() => {});
  }, []);

  const preset = STAGE_PRESETS.find((p) => p.id === presetId) ?? STAGE_PRESETS[0];

  const pickDir = async () => {
    try {
      const picked = await ProjectService.PickFolder("Choose parent folder for project");
      if (picked) setParentDir(picked);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError("");
    try {
      const detail = await ProjectService.CreateProject({
        name: name.trim(),
        parentDir: parentDir.trim(),
        stages: preset.stages,
        includeSampleJob,
        includeSamplePipe,
        generateActions,
        initGit,
        defaultBranch: "main",
        runnerLabel: runnerLabel.trim() || "ubuntu-latest",
        authMethod,
      });
      props.onCreated(detail.entry.id);
    } catch (ex) {
      setError(errorText(ex));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="New Databricks Project (DABs)" onClose={props.onClose}>
      <form onSubmit={submit} className="dialog-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="proj-field">
          <label>Project name</label>
          <input
            autoFocus
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="customer_analytics"
          />
        </div>

        <div className="proj-field">
          <label>Parent folder</label>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              style={{ flex: 1 }}
              value={parentDir}
              onChange={(e) => setParentDir(e.target.value)}
              placeholder="~/Documents/dbx-projects"
            />
            <button type="button" className="btn small" onClick={pickDir}>
              Browse…
            </button>
          </div>
        </div>

        <div className="proj-field">
          <label>Environment & promotion topology</label>
          <select value={presetId} onChange={(e) => setPresetId(e.target.value)}>
            {STAGE_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          <span className="muted" style={{ fontSize: 11 }}>{preset.description}</span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
          <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input type="checkbox" checked={includeSampleJob} onChange={(e) => setIncludeSampleJob(e.target.checked)} />
            Include starter Lakeflow Job (`resources/main.job.yml`)
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input type="checkbox" checked={includeSamplePipe} onChange={(e) => setIncludeSamplePipe(e.target.checked)} />
            Include starter Lakeflow Declarative Pipeline (`resources/etl.pipeline.yml`)
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input type="checkbox" checked={generateActions} onChange={(e) => setGenerateActions(e.target.checked)} />
            Generate GitHub Enterprise / Actions stage-gated workflow
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input type="checkbox" checked={initGit} onChange={(e) => setInitGit(e.target.checked)} />
            Initialize local Git repository
          </label>
        </div>

        {generateActions && (
          <div className="proj-grid-2">
            <div className="proj-field">
              <label>GitHub Actions Auth</label>
              <select value={authMethod} onChange={(e) => setAuthMethod(e.target.value as "oidc" | "sp-secret")}>
                <option value="oidc">GitHub OIDC Federation (Recommended)</option>
                <option value="sp-secret">Service Principal Client Secret</option>
              </select>
            </div>
            <div className="proj-field">
              <label>Actions Runner Label</label>
              <input value={runnerLabel} onChange={(e) => setRunnerLabel(e.target.value)} placeholder="ubuntu-latest" />
            </div>
          </div>
        )}

        {error && <div className="notice error">{error}</div>}

        <div className="dialog-foot">
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
            {busy ? "Creating…" : "Create Project"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function PipelineConfigDialog(props: {
  projectId: string;
  pipeline: PipelineConfig;
  initialTab?: "stages" | "workflow";
  onClose: () => void;
  onSaved: () => void;
}) {
  const [cfg, setCfg] = useState<PipelineConfig>(() => ({
    ...props.pipeline,
    stages: (props.pipeline.stages ?? []).map((s) => ({ ...s, variables: { ...(s.variables ?? {}) } })),
  }));
  const [tab, setTab] = useState<"stages" | "workflow">(props.initialTab ?? "stages");
  const [syncBundle, setSyncBundle] = useState(true);
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (tab === "workflow") {
      ProjectService.GenerateWorkflowPreview(props.projectId, cfg)
        .then(setPreview)
        .catch((e) => setError(errorText(e)));
    }
  }, [tab, cfg, props.projectId]);

  const stagesList = cfg.stages ?? [];

  const updateStage = (idx: number, patch: Partial<StageConfig>) => {
    const stages = [...stagesList];
    stages[idx] = { ...stages[idx], ...patch };
    setCfg({ ...cfg, stages });
  };

  const addStage = () => {
    const n = stagesList.length + 1;
    setCfg({
      ...cfg,
      stages: [
        ...stagesList,
        {
          name: `stage_${n}`,
          label: `Stage ${n}`,
          target: `stage_${n}`,
          mode: "development",
          delivery: "guarded-direct",
          githubEnvironment: `stage_${n}`,
          catalog: "",
          schema: "default",
          variables: {},
          requirePlan: true,
        },
      ],
    });
  };

  const moveStage = (idx: number, delta: number) => {
    const to = idx + delta;
    if (to < 0 || to >= stagesList.length) return;
    const stages = [...stagesList];
    const [item] = stages.splice(idx, 1);
    stages.splice(to, 0, item);
    setCfg({ ...cfg, stages });
  };

  const removeStage = (idx: number) => {
    setCfg({ ...cfg, stages: stagesList.filter((_, i) => i !== idx) });
  };

  const save = async () => {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await ProjectService.SavePipelineConfig(props.projectId, cfg, syncBundle);
      props.onSaved();
      props.onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const writeWorkflow = async () => {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const rel = await ProjectService.WriteWorkflowFile(props.projectId, cfg);
      setStatus(`Wrote ${rel}`);
      props.onSaved();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Configure Promotion Pipeline & GitHub Actions" onClose={props.onClose}>
      <div className="dialog-body" style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "72vh", overflow: "auto", minWidth: 560 }}>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className={`btn small${tab === "stages" ? " primary" : ""}`} onClick={() => setTab("stages")}>
            Stages & Policies ({stagesList.length})
          </button>
          <button type="button" className={`btn small${tab === "workflow" ? " primary" : ""}`} onClick={() => setTab("workflow")}>
            GitHub Actions Workflow
          </button>
        </div>

        {tab === "stages" ? (
          <>
            <div className="proj-grid-2">
              <div className="proj-field">
                <label>Default Branch</label>
                <input
                  value={cfg.defaultBranch}
                  onChange={(e) => setCfg({ ...cfg, defaultBranch: e.target.value })}
                  placeholder="main"
                />
              </div>
              <div className="proj-field">
                <label>Actions Runner Label</label>
                <input
                  value={cfg.runnerLabel ?? "ubuntu-latest"}
                  onChange={(e) => setCfg({ ...cfg, runnerLabel: e.target.value })}
                  placeholder="ubuntu-latest or self-hosted"
                />
              </div>
              <div className="proj-field">
                <label>CI Auth Method</label>
                <select value={cfg.authMethod || "oidc"} onChange={(e) => setCfg({ ...cfg, authMethod: e.target.value })}>
                  <option value="oidc">GitHub OIDC Federation</option>
                  <option value="sp-secret">Service Principal Client Secret</option>
                </select>
              </div>
            </div>

            {stagesList.map((st, idx) => (
              <div key={idx} className="proj-task-row">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong>Stage #{idx + 1}: {st.label || st.name}</strong>
                  <div style={{ display: "flex", gap: 4 }}>
                    <button type="button" className="btn small" disabled={idx === 0} onClick={() => moveStage(idx, -1)}>
                      ↑
                    </button>
                    <button type="button" className="btn small" disabled={idx === stagesList.length - 1} onClick={() => moveStage(idx, 1)}>
                      ↓
                    </button>
                    <button type="button" className="btn small" disabled={stagesList.length <= 1} onClick={() => removeStage(idx)}>
                      Remove
                    </button>
                  </div>
                </div>
                <div className="proj-grid-2">
                  <div className="proj-field">
                    <label>Stage ID / DABs Target</label>
                    <input
                      value={st.name}
                      onChange={(e) => updateStage(idx, { name: e.target.value, target: e.target.value })}
                    />
                  </div>
                  <div className="proj-field">
                    <label>Display Label</label>
                    <input value={st.label} onChange={(e) => updateStage(idx, { label: e.target.value })} />
                  </div>
                  <div className="proj-field">
                    <label>Delivery Mode</label>
                    <select value={st.delivery} onChange={(e) => updateStage(idx, { delivery: e.target.value })}>
                      <option value="direct">Direct (fast local deploy)</option>
                      <option value="guarded-direct">Guarded Direct (plan + confirm)</option>
                      <option value="pr-gated">PR / GitHub Actions Stage Gate</option>
                    </select>
                  </div>
                  <div className="proj-field">
                    <label>Bundle Mode</label>
                    <select value={st.mode} onChange={(e) => updateStage(idx, { mode: e.target.value })}>
                      <option value="development">development</option>
                      <option value="production">production</option>
                    </select>
                  </div>
                  <div className="proj-field">
                    <label>Target Catalog</label>
                    <input value={st.catalog ?? ""} onChange={(e) => updateStage(idx, { catalog: e.target.value })} />
                  </div>
                  <div className="proj-field">
                    <label>Target Schema</label>
                    <input value={st.schema ?? ""} onChange={(e) => updateStage(idx, { schema: e.target.value })} />
                  </div>
                  {enabled("D2") && <div className="proj-field">
                    <label>Required checks (comma separated)</label>
                    <input defaultValue={st.requiredChecks?.join(", ") ?? ""} placeholder="pytest, row_count"
                      onChange={(e)=>updateStage(idx,{requiredChecks:e.target.value.split(",").map(s=>s.trim()).filter(Boolean)})}/>
                  </div>}
                  <div className="proj-field">
                    <label>GitHub Environment Gate</label>
                    <input
                      value={st.githubEnvironment ?? ""}
                      onChange={(e) => updateStage(idx, { githubEnvironment: e.target.value })}
                      placeholder={st.name}
                    />
                  </div>
                  <div className="proj-field">
                    <label>Workspace Host (optional, for teammate auto-bind)</label>
                    <input
                      value={st.host ?? ""}
                      onChange={(e) => updateStage(idx, { host: e.target.value })}
                      placeholder="https://adb-xxxx.azuredatabricks.net"
                    />
                  </div>
                  <div className="proj-field">
                    <label>Databricks Git Folder Path (optional)</label>
                    <input
                      value={st.gitFolderPath ?? ""}
                      onChange={(e) => updateStage(idx, { gitFolderPath: e.target.value })}
                      placeholder="/Workspace/Users/you/my-project"
                    />
                  </div>
                </div>
              </div>
            ))}

            <button type="button" className="btn small" onClick={addStage}>
              ＋ Add Stage
            </button>

            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
              <input type="checkbox" checked={syncBundle} onChange={(e) => setSyncBundle(e.target.checked)} />
              Also sync targets & variables into `databricks.yml`
            </label>
          </>
        ) : (
          <>
            <p className="muted" style={{ fontSize: 12 }}>
              Generates `.github/workflows/databricks-deploy.yml` with PR validation, bundle plan step summaries, and GitHub Environment approval gates compatible with GitHub Enterprise.
            </p>
            <pre
              className="proj-log-pre"
              style={{
                border: "1px solid var(--border)",
                borderRadius: 6,
                padding: 10,
                maxHeight: 340,
                overflow: "auto",
                background: "var(--surface-2)",
              }}
            >
              {preview}
            </pre>
            {status && <div className="notice">{status}</div>}
          </>
        )}

        {error && <div className="notice error">{error}</div>}

        <div className="dialog-foot">
          <button type="button" className="btn" onClick={props.onClose}>
            Close
          </button>
          {tab === "workflow" ? (
            <button type="button" className="btn primary" disabled={busy} onClick={writeWorkflow}>
              {busy ? "Writing…" : "Write .github/workflows/databricks-deploy.yml"}
            </button>
          ) : (
            <button type="button" className="btn primary" disabled={busy} onClick={save}>
              {busy ? "Saving…" : "Save Pipeline"}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function PromotePRDialog(props: {
  projectId: string;
  projectName: string;
  stage: StageConfig;
  defaultBranch: string;
  currentBranch: string;
  onClose: () => void;
  onPromoted: () => void;
}) {
  const [branchName, setBranchName] = useState(
    props.currentBranch && props.currentBranch !== props.defaultBranch
      ? props.currentBranch
      : `promote/${props.stage.name}-${new Date().toISOString().slice(0, 10)}`,
  );
  const [title, setTitle] = useState(`Promote ${props.projectName} to ${props.stage.label} (${props.stage.target})`);
  const [notes, setNotes] = useState("");
  const [includePlan, setIncludePlan] = useState(true);
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PromotionPRResult | null>(null);
  const [error, setError] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await ProjectService.PromoteStageViaPR(
        props.projectId,
        props.stage.name,
        branchName.trim(),
        title.trim(),
        notes.trim(),
        includePlan,
        draft,
      );
      setResult(res);
      props.onPromoted();
    } catch (ex) {
      setError(errorText(ex));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Promote to ${props.stage.label} via Pull Request`} onClose={props.onClose}>
      {result ? (
        <div className="dialog-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="notice">
            {result.pr.created
              ? `Pull Request created on ${result.branch} → ${result.baseBranch}.`
              : result.pr.message || "Prepared promotion branch."}
          </div>
          {result.pushNote && <div className="muted" style={{ fontSize: 12 }}>{result.pushNote}</div>}
          {result.plan?.summary && (
            <div style={{ fontSize: 12 }}>
              <strong>Attached Bundle Plan:</strong> {result.plan.summary}
            </div>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {result.pr.url && (
              <button type="button" className="btn primary" onClick={() => openExternal(result.pr.url)}>
                Open Pull Request ↗
              </button>
            )}
            {!result.pr.url && result.pr.fallbackUrl && (
              <button type="button" className="btn primary" onClick={() => openExternal(result.pr.fallbackUrl!)}>
                Open Compare / Create PR in Browser ↗
              </button>
            )}
          </div>
          <div className="dialog-foot">
            <button type="button" className="btn" onClick={props.onClose}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="dialog-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p className="muted" style={{ fontSize: 12 }}>
            <strong>{props.stage.label}</strong> uses enterprise stage-gated delivery (
            <code className="mono">{props.stage.githubEnvironment || props.stage.name}</code>). This validates your
            bundle, pushes your branch, and opens a GitHub / GitHub Enterprise PR targeting{" "}
            <code className="mono">{props.defaultBranch}</code>.
          </p>
          <div className="proj-field">
            <label>Promotion Branch</label>
            <input value={branchName} onChange={(e) => setBranchName(e.target.value)} required />
          </div>
          <div className="proj-field">
            <label>Pull Request Title</label>
            <input value={title} onChange={(e) => setTitle(e.target.value)} required />
          </div>
          <div className="proj-field">
            <label>Release / Change Notes (optional)</label>
            <textarea
              rows={3}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Summary of changes, validation notes, or ticket ID…"
            />
          </div>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
            <input type="checkbox" checked={includePlan} onChange={(e) => setIncludePlan(e.target.checked)} />
            Run read-only `databricks bundle plan` and attach diff summary to PR
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
            <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
            Open as Draft PR
          </label>
          {error && <div className="notice error">{error}</div>}
          <div className="dialog-foot">
            <button type="button" className="btn" onClick={props.onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? "Preparing PR…" : "Validate, Push & Create PR"}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

export function GraduateScratchDialog(props: {
  sourcePath: string;
  sourceName: string;
  kind: "sql" | "notebook" | "python";
  onClose: () => void;
  onGraduated: (projectId: string, relPath: string) => void;
}) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [mode, setMode] = useState<"existing" | "new">("new");
  const [selectedProjectPath, setSelectedProjectPath] = useState("");
  const [projectName, setProjectName] = useState(
    props.sourceName.replace(/\.(sql|py)$/i, "").replace(/[^a-zA-Z0-9_-]+/g, "_") || "my_databricks_project",
  );
  const [parentDir, setParentDir] = useState("");
  const [addJobTask, setAddJobTask] = useState(true);
  const [initGit, setInitGit] = useState(true);
  const [generateAction, setGenerateAction] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    ProjectService.ListProjects()
      .then((list) => {
        const valid = (list ?? []).filter((p) => p.exists);
        setProjects(valid);
        if (valid.length > 0) {
          setMode("existing");
          setSelectedProjectPath(valid[0].path);
        }
      })
      .catch(() => {});
    ProjectService.DefaultProjectsDir()
      .then(setParentDir)
      .catch(() => {});
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await ProjectService.GraduateScratchFile({
        sourcePath: props.sourcePath,
        kind: props.kind,
        projectDir: mode === "existing" ? selectedProjectPath : parentDir,
        projectName: projectName.trim(),
        createNew: mode === "new",
        addJobTask,
        initGit,
        stages: STAGE_PRESETS[0].stages,
        generateAction,
      });
      props.onGraduated(res.project.entry.id, res.fileRelPath);
    } catch (ex) {
      setError(errorText(ex));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Graduate "${props.sourceName}" to Project`} onClose={props.onClose}>
      <form onSubmit={submit} className="dialog-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <p className="muted" style={{ fontSize: 12 }}>
          Copies this scratchpad file into a Databricks Asset Bundle project so you can version it in Git, wire it into
          a Lakeflow Job, and promote it across Dev, Test, and Prod.
        </p>

        {projects.length > 0 && (
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className={`btn small${mode === "existing" ? " primary" : ""}`}
              onClick={() => setMode("existing")}
            >
              Add to existing project
            </button>
            <button
              type="button"
              className={`btn small${mode === "new" ? " primary" : ""}`}
              onClick={() => setMode("new")}
            >
              Create new project
            </button>
          </div>
        )}

        {mode === "existing" ? (
          <div className="proj-field">
            <label>Destination Project</label>
            <select value={selectedProjectPath} onChange={(e) => setSelectedProjectPath(e.target.value)}>
              {projects.map((p) => (
                <option key={p.id} value={p.path}>
                  {p.name} ({p.path})
                </option>
              ))}
            </select>
          </div>
        ) : (
          <>
            <div className="proj-field">
              <label>New Project Name</label>
              <input value={projectName} onChange={(e) => setProjectName(e.target.value)} required />
            </div>
            <div className="proj-field">
              <label>Parent Folder</label>
              <input value={parentDir} onChange={(e) => setParentDir(e.target.value)} />
            </div>
            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
              <input type="checkbox" checked={initGit} onChange={(e) => setInitGit(e.target.checked)} />
              Initialize Git repository
            </label>
            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
              <input type="checkbox" checked={generateAction} onChange={(e) => setGenerateAction(e.target.checked)} />
              Generate GitHub Actions stage-gated deploy workflow
            </label>
          </>
        )}

        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
          <input type="checkbox" checked={addJobTask} onChange={(e) => setAddJobTask(e.target.checked)} />
          Create a starter Lakeflow Job referencing this file
        </label>

        {error && <div className="notice error">{error}</div>}

        <div className="dialog-foot">
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? "Graduating…" : "Graduate to Project"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function NewProjectFileDialog(props: {
  onClose: () => void;
  onCreateFile: (relPath: string, kind: string) => Promise<void>;
  onCreateJob: (key: string) => Promise<void>;
  onCreatePipeline: (key: string) => Promise<void>;
}) {
  const [kind, setKind] = useState<"notebook" | "sql" | "python" | "job" | "pipeline">("notebook");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const raw = name.trim();
    if (!raw) return;
    setBusy(true);
    setError("");
    try {
      if (kind === "job") {
        await props.onCreateJob(raw);
      } else if (kind === "pipeline") {
        await props.onCreatePipeline(raw);
      } else if (kind === "sql") {
        const p = raw.includes("/") ? raw : `src/sql/${raw.endsWith(".sql") ? raw : raw + ".sql"}`;
        await props.onCreateFile(p, "sql");
      } else if (kind === "notebook") {
        const p = raw.includes("/") ? raw : `src/notebooks/${raw.endsWith(".py") ? raw : raw + ".py"}`;
        await props.onCreateFile(p, "notebook");
      } else {
        const p = raw.includes("/") ? raw : `src/${raw.endsWith(".py") ? raw : raw + ".py"}`;
        await props.onCreateFile(p, "python");
      }
      props.onClose();
    } catch (ex) {
      setError(errorText(ex));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="New Project Asset" onClose={props.onClose}>
      <form onSubmit={submit} className="dialog-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="proj-field">
          <label>Asset Type</label>
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="notebook">Databricks Notebook (.py)</option>
            <option value="sql">SQL Query (.sql)</option>
            <option value="python">Python Module (.py)</option>
            <option value="job">Lakeflow Job (DABs YAML)</option>
            <option value="pipeline">Lakeflow Declarative Pipeline (DABs YAML)</option>
          </select>
        </div>
        <div className="proj-field">
          <label>{kind === "job" || kind === "pipeline" ? "Resource Key" : "File Name (or relative path)"}</label>
          <input
            autoFocus
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={
              kind === "sql"
                ? "revenue_rollup.sql"
                : kind === "job"
                  ? "daily_rollup_job"
                  : kind === "pipeline"
                    ? "silver_etl_pipeline"
                    : "transform.py"
            }
          />
        </div>
        {error && <div className="notice error">{error}</div>}
        <div className="dialog-foot">
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
            {busy ? "Creating…" : "Create"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
