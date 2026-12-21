import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Events } from "@wailsio/runtime";
import {
  GitService,
  NotebookService,
  ProjectService,
  SQLService,
  type Cluster,
  type ProjectDetail,
  type ProjectFileContent,
  type ProjectSummary,
  type Warehouse,
  type Workspace,
} from "../../bindings/dbx-desktop";
import type {
  PlanResult,
  StreamEvent as BundleStreamEvent,
  ValidationResult,
} from "../../bindings/dbx-desktop/internal/bundles/models";
import type {
  FileNode,
  JobResource,
  PipelineResource,
  StageConfig,
} from "../../bindings/dbx-desktop/internal/projects/models";
import type { Result as SQLResult } from "../../bindings/dbx-desktop/internal/sqlexec/models";
import { ConfirmDialog } from "../dialogs";
import { GenieIcon, GeniePanel } from "../genie/GeniePanel";
import { displayName, errorText } from "../lib";
import { CellEditor } from "../notebook/CellEditor";
import { CellOutput, type CellRunState } from "../notebook/CellOutput";
import { newCell, parseNotebook, serializeNotebook, type Cell } from "../notebook/format";
import { ScriptEditor, type ScriptEditorHandle } from "../notebook/ScriptEditor";
import { Editor, type EditorHandle } from "../sql/Editor";
import { ResultsGrid } from "../sql/ResultsGrid";
import { classify } from "../sqlsplit";
import { effectiveSecurity, isSqlBlocked, needsSqlConfirm } from "../workspaces/model";
import { GitHubPanel } from "./GitHubPanel";
import {
  canDirectDeploy,
  deliveryLabel,
  deliveryTone,
  fileKindBadge,
  needsDeployConfirmation,
  nextStage,
} from "./model";
import {
  CreateProjectDialog,
  NewProjectFileDialog,
  PipelineConfigDialog,
  PromotePRDialog,
} from "./ProjectDialogs";
import { JobResourceEditor, PipelineResourceEditor } from "./ResourceEditors";
import { ProjectSecretsPanel } from "../secrets/ProjectSecretsPanel";
import { CompareDialog } from "./CompareDialog";
import { PythonDialog, SearchDialog } from "./ProjectTools";
import { useWorkspaceConnection, connectWorkspace } from "../workspaces/connectionStore";
import { useCapabilityRecord } from "../access/useCapabilities";
import { ChecksDialog } from "./ChecksDialog";
import { enabled } from "../shared/features";
import "./projects.css";

type SideTab = "files" | "resources" | "secrets" | "git" | "ci";
type ActiveEditor =
  | { kind: "file"; file: ProjectFileContent }
  | { kind: "job"; job: JobResource }
  | { kind: "pipeline"; pipeline: PipelineResource }
  | null;

type DialogKind =
  | { kind: "tests" | "search" | "python" | "compare" }
  | { kind: "create" }
  | { kind: "pipeline"; tab: "stages" | "workflow" }
  | { kind: "promote"; stage: StageConfig }
  | { kind: "new-file" }
  | { kind: "confirm-deploy"; stage: StageConfig; typed: boolean }
  | { kind: "confirm-sql"; statement: string; risk: string; typed: boolean }
  | null;

function FileTree(props: {
  nodes: FileNode[];
  depth?: number;
  selectedRelPath: string;
  openFolders: Record<string, boolean>;
  onToggleFolder: (rel: string) => void;
  onSelectFile: (node: FileNode) => void;
}) {
  const depth = props.depth ?? 0;
  return (
    <>
      {props.nodes.map((node) => {
        if (node.isDir) {
          const isOpen = props.openFolders[node.relPath] ?? depth < 2;
          return (
            <div key={node.relPath}>
              <button
                type="button"
                className="proj-tree-node"
                style={{ paddingLeft: 6 + depth * 12 }}
                onClick={() => props.onToggleFolder(node.relPath)}
              >
                <span aria-hidden="true">{isOpen ? "▾" : "▸"}</span>
                <span>{node.name}</span>
              </button>
              {isOpen && (node.children?.length ?? 0) > 0 && (
                <FileTree
                  nodes={node.children!}
                  depth={depth + 1}
                  selectedRelPath={props.selectedRelPath}
                  openFolders={props.openFolders}
                  onToggleFolder={props.onToggleFolder}
                  onSelectFile={props.onSelectFile}
                />
              )}
            </div>
          );
        }
        return (
          <button
            key={node.relPath}
            type="button"
            className={`proj-tree-node${props.selectedRelPath === node.relPath ? " active" : ""}`}
            style={{ paddingLeft: 10 + depth * 12 }}
            onClick={() => props.onSelectFile(node)}
          >
            <span className={`proj-kind-pill kind-${node.kind}`}>{fileKindBadge(node.kind)}</span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {node.name}
            </span>
          </button>
        );
      })}
    </>
  );
}

export function ProjectsView(props: {
  workspaces: Workspace[];
  initialRequest?: { projectId: string; fileRelPath?: string } | null;
  onConsumeRequest?: () => void;
}) {
  const selectableWs = useMemo(
    () => props.workspaces.filter((w) => !w.profile.isAccount),
    [props.workspaces],
  );
  const wsByProfile = useMemo(() => {
    const m = new Map<string, Workspace>();
    for (const w of selectableWs) m.set(w.profile.name, w);
    return m;
  }, [selectableWs]);

  const [summaries, setSummaries] = useState<ProjectSummary[]>([]);
  const [activeId, setActiveId] = useState("");
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [activeStageName, setActiveStageName] = useState("");
  const [sideTab, setSideTab] = useState<SideTab>("files");
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({});
  const [editor, setEditor] = useState<ActiveEditor>(null);
  const [content, setContent] = useState("");
  const [cells, setCells] = useState<Cell[]>([]);
  const [dirty, setDirty] = useState(false);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [currentBranch, setCurrentBranch] = useState("main");

  // Local IDE execution state (reusing SQLService & NotebookService)
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseId, setWarehouseId] = useState("");
  const [sqlRunning, setSqlRunning] = useState(false);
  const [sqlResult, setSqlResult] = useState<SQLResult | null>(null);
  const [sqlVarsPreview, setSqlVarsPreview] = useState<{ subs: string[]; unresolved: string[] } | null>(null);

  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [computeId, setComputeId] = useState("serverless");
  const [cellRuns, setCellRuns] = useState<Record<string, CellRunState>>({});
  const [genieOpen, setGenieOpen] = useState(false);

  // Bottom bundle console / plan drawer state
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [bundleBusy, setBundleBusy] = useState(false);
  const [activeRunId, setActiveRunId] = useState("");
  const [bundleLogs, setBundleLogs] = useState<string[]>([]);
  const [validation, setValidation] = useState<ValidationResult | null>(null);
  const [plan, setPlan] = useState<PlanResult | null>(null);

  const sqlEditorRef = useRef<EditorHandle>(null);
  const scriptEditorRef = useRef<ScriptEditorHandle>(null);

  const loadList = useCallback(async (preferId?: string) => {
    try {
      const [list, savedActive] = await Promise.all([
        ProjectService.ListProjects(),
        ProjectService.ActiveProjectID().catch(() => ""),
      ]);
      const items = list ?? [];
      setSummaries(items);
      const nextId =
        preferId && items.some((p) => p.id === preferId)
          ? preferId
          : savedActive && items.some((p) => p.id === savedActive)
            ? savedActive
            : items[0]?.id ?? "";
      setActiveId(nextId);
      setError("");
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    if (!id) {
      setDetail(null);
      setEditor(null);
      return;
    }
    try {
      const d = await ProjectService.LoadProject(id);
      setDetail(d);
      const firstStage = d.pipeline.stages?.[0]?.name ?? "";
      setActiveStageName((cur) => {
        if (cur && d.pipeline.stages?.some((s) => s.name === cur)) return cur;
        if (d.entry.activeStage && d.pipeline.stages?.some((s) => s.name === d.entry.activeStage)) {
          return d.entry.activeStage;
        }
        return firstStage;
      });
      GitService.Status(id)
        .then((gs) => {
          if (gs.isRepo && gs.branch) setCurrentBranch(gs.branch);
        })
        .catch(() => {});
      setError("");
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  useEffect(() => {
    if (activeId) {
      ProjectService.SetActiveProject(activeId).catch(() => {});
      loadDetail(activeId);
    } else {
      setDetail(null);
      setEditor(null);
    }
  }, [activeId, loadDetail]);

  // Honor external open requests (e.g. after graduating a scratchpad file)
  useEffect(() => {
    const req = props.initialRequest;
    if (!req) return;
    (async () => {
      await loadList(req.projectId);
      if (req.fileRelPath) {
        try {
          const fc = await ProjectService.ReadFile(req.projectId, req.fileRelPath);
          openFileContent(fc);
        } catch {
          // ignore if missing
        }
      }
      props.onConsumeRequest?.();
    })();
  }, [props.initialRequest, loadList, props.onConsumeRequest]);

  // Subscribe to streaming DABs bundle events, batching rapid log lines per frame.
  useEffect(() => {
    const pendingLines: string[] = [];
    let rafId = 0;
    const flush = () => {
      rafId = 0;
      if (pendingLines.length === 0) return;
      const batch = pendingLines.splice(0, pendingLines.length);
      setConsoleOpen(true);
      setBundleLogs((prev) => {
        const combined = prev.length + batch.length > 400 ? [...prev.slice(-(400 - batch.length)), ...batch] : [...prev, ...batch];
        return combined;
      });
    };
    const off = Events.On("bundle-event", (event) => {
      const ev = event.data as BundleStreamEvent;
      if (!ev || ev.projectId !== activeId) return;
      pendingLines.push(ev.line);
      if (!rafId) rafId = requestAnimationFrame(flush);
    });
    return () => {
      off();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [activeId]);

  const stages = detail?.pipeline.stages ?? [];
  const activeStage = stages.find((s) => s.name === activeStageName) ?? stages[0];
  const activeProfile = activeStage ? detail?.stageProfiles?.[activeStage.name] ?? "" : "";
  const activeWs = activeProfile ? wsByProfile.get(activeProfile) : undefined;
  const activeSec = activeWs ? effectiveSecurity(activeWs.meta) : null;

  const stageConnection = useWorkspaceConnection(activeProfile);
  const access = useCapabilityRecord(activeProfile);
  const completion=useMemo(() => {
    if (!activeWs || !activeStage || stageConnection.status!=="connected" || access?.caps?.authError || access?.caps?.unityCatalog==="no") return undefined;
    const defaults = activeWs.meta.execution;
    const execution = {...defaults,defaultCatalog:activeStage.variables?.catalog || activeStage.catalog || defaults?.defaultCatalog,
      defaultSchema:activeStage.variables?.schema || activeStage.schema || defaults?.defaultSchema};
    return {workspace:{...activeWs,meta:{...activeWs.meta,execution}},authEpoch:access?.loadedEpoch??0};
  },[activeWs,activeStage,stageConnection.status,access]);
  const stageScope = JSON.stringify([activeId, activeStageName, activeProfile, stageConnection.user]);
  const currentScope = useRef(stageScope);
  currentScope.current = stageScope;
  useEffect(() => {
    setCellRuns({});
    setSqlResult(null);
    setSqlVarsPreview(null);
    setWarehouseId("");
    setWarehouses([]);
    setClusters([]);
    setComputeId("serverless");
  }, [stageScope]);
  // Load warehouses & clusters for the active stage's workspace profile
  useEffect(() => {
    if (!activeProfile || stageConnection.status !== "connected") {
      setWarehouses([]);
      setWarehouseId("");
      setClusters([]);
      return;
    }
    let current = true;
    SQLService.ListWarehouses(activeProfile)
      .then((list) => {
        if (!current) return;
        const items = list ?? [];
        setWarehouses(items);
        setWarehouseId((cur) => {
          if (activeStage?.warehouseId && items.some((w) => w.id === activeStage.warehouseId)) {
            return activeStage.warehouseId;
          }
          if (cur && items.some((w) => w.id === cur)) return cur;
          return items.find((w) => w.state === "RUNNING")?.id ?? items[0]?.id ?? "";
        });
      })
      .catch(() => { if (current) setWarehouses([]); });
    NotebookService.ListClusters(activeProfile)
      .then((list) => { if(current) setClusters(list ?? []); })
      .catch(() => { if(current) setClusters([]); });
    return () => { current = false; };
  }, [stageScope, activeProfile, activeStage?.warehouseId, stageConnection.status, stageConnection.user]);

  const openFileContent = (fc: ProjectFileContent) => {
    setEditor({ kind: "file", file: fc });
    setContent(fc.content);
    setCells(fc.kind === "notebook" ? parseNotebook(fc.content) : []);
    setDirty(false);
    setSqlResult(null);
    setSqlVarsPreview(null);
  };

  const openFileNode = async (node: FileNode) => {
    if (!detail) return;
    // Open Lakeflow Job or Pipeline directly in visual editor when recognized
    if (node.kind === "job") {
      const matched = (detail.resources.jobs ?? []).find((j) => j.filePath === node.relPath);
      if (matched) {
        setEditor({ kind: "job", job: matched });
        setDirty(false);
        return;
      }
    }
    if (node.kind === "pipeline") {
      const matched = (detail.resources.pipelines ?? []).find((p) => p.filePath === node.relPath);
      if (matched) {
        setEditor({ kind: "pipeline", pipeline: matched });
        setDirty(false);
        return;
      }
    }
    try {
      const fc = await ProjectService.ReadFile(detail.entry.id, node.relPath);
      openFileContent(fc);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const saveCurrentFile = useCallback(async () => {
    if (!detail || editor?.kind !== "file") return;
    const text = editor.file.kind === "notebook" ? serializeNotebook(cells) : content;
    try {
      await ProjectService.WriteFile(detail.entry.id, editor.file.relPath, text);
      setDirty(false);
      setEditor({ kind: "file", file: { ...editor.file, content: text } });
      if (editor.file.kind === "bundle" || editor.file.kind === "yaml" || editor.file.kind === "workflow") {
        await loadDetail(detail.entry.id);
      }
    } catch (e) {
      setError(errorText(e));
    }
  }, [detail, editor, cells, content, loadDetail]);

  // Cmd/Ctrl+S saves the active project file
  useEffect(() => {
    const isMac = navigator.userAgent.includes("Mac");
    const onKey = (e: KeyboardEvent) => {
      if ((isMac ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === "s") {
        if (editor?.kind === "file") {
          e.preventDefault();
          saveCurrentFile();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editor, saveCurrentFile]);

  const executeSQL = async (rawStatement: string, confirmed = false) => {
    if (!detail || !activeStage || !activeProfile || !warehouseId || editor?.kind !== "file") return;
    if (activeSec && isSqlBlocked(classify(rawStatement), activeSec)) {
      setError(`Workspace "${activeProfile}" is read-only — data-changing SQL is blocked.`);
      return;
    }
    const resolved = await ProjectService.ResolveStageVars(detail.entry.id, activeStage.name, rawStatement);
    if(currentScope.current!==stageScope) return;
    setSqlVarsPreview({
      subs: (resolved.substitutions ?? []).map((s) => `${s.token} → ${s.value}`),
      unresolved: resolved.unresolved ?? [],
    });
    const stmt = resolved.text;
    const risk = classify(stmt);
    if (!confirmed && activeWs && needsSqlConfirm(risk, effectiveSecurity(activeWs.meta))) {
      setDialog({
        kind: "confirm-sql",
        statement: stmt,
        risk,
        typed: effectiveSecurity(activeWs.meta).level === "strict" || activeWs.meta.prod,
      });
      return;
    }
    setSqlRunning(true);
    setError("");
    const whName = warehouses.find((w) => w.id === warehouseId)?.name ?? warehouseId;
    try {
      const res = await SQLService.RunQueryInFile(
        activeProfile,
        warehouseId,
        whName,
        editor.file.absPath,
        editor.file.name,
        stmt,
        crypto.randomUUID(),
      );
      if (currentScope.current===stageScope) setSqlResult(res);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSqlRunning(false);
    }
  };

  const runPythonCode = async (key: string, rawCode: string) => {
    if (!detail || !activeStage || !activeProfile || editor?.kind !== "file") return;
    if (stageConnection.status!=="connected") {setError("Connect the bound workspace before running code.");return;}
    if (activeSec?.readOnly) {
      setError(`Workspace "${activeProfile}" is read-only — notebook execution is blocked.`);
      return;
    }
    const resolved = await ProjectService.ResolveStageVars(detail.entry.id, activeStage.name, rawCode);
    if(currentScope.current!==stageScope) return;
    const runId = crypto.randomUUID();
    const computeName =
      computeId === "serverless"
        ? "Serverless"
        : clusters.find((c) => c.id === computeId)?.name ?? computeId;
    setCellRuns((cur) => ({
      ...cur,
      [key]: { runId, phase: "running", startedAt: Date.now(), clusterName: computeName },
    }));
    try {
      const res = await NotebookService.RunCell(
        activeProfile,
        computeId,
        editor.file.absPath,
        resolved.text,
        runId,
      );
      if (currentScope.current===stageScope) setCellRuns((cur) => ({
        ...cur,
        [key]: { ...cur[key], phase: "done", result: res },
      }));
    } catch (e) {
      setError(errorText(e));
      if(currentScope.current===stageScope) setCellRuns((cur) => ({
        ...cur,
        [key]: { ...cur[key], phase: "done" },
      }));
    }
  };

  // Bundle actions
  const runValidate = async () => {
    if (!detail || !activeStage) return;
    setBundleBusy(true);
    setConsoleOpen(true);
    setValidation(null);
    setError("");
    try {
      const res = await ProjectService.ValidateStage(detail.entry.id, activeStage.name);
      setValidation(res);
      setBundleLogs(res.rawOutput ? res.rawOutput.split("\n") : [res.valid ? "Bundle is valid." : "Validation failed."]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBundleBusy(false);
    }
  };

  const runPlan = async () => {
    if (!detail || !activeStage) return;
    setBundleBusy(true);
    setConsoleOpen(true);
    setPlan(null);
    setError("");
    try {
      const res = await ProjectService.PlanStage(detail.entry.id, activeStage.name);
      setPlan(res);
      setBundleLogs(res.rawOutput ? res.rawOutput.split("\n") : [res.summary || res.error || "Plan finished."]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBundleBusy(false);
    }
  };

  const executeDeploy = async (stage: StageConfig) => {
    if (!detail) return;
    const runId = crypto.randomUUID();
    setActiveRunId(runId);
    setBundleBusy(true);
    setConsoleOpen(true);
    setBundleLogs([`Deploying ${detail.entry.name} to ${stage.label} (${stage.target})…`]);
    setError("");
    try {
      const res = await ProjectService.DeployStage(detail.entry.id, stage.name, runId);
      if (!res.success && !res.cancelled && res.error) {
        setError(res.error);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBundleBusy(false);
      setActiveRunId("");
    }
  };

  const handleDeployClick = (stage: StageConfig) => {
    const ws = wsByProfile.get(detail?.stageProfiles?.[stage.name] ?? "");
    const check = canDirectDeploy(stage, ws);
    if (!check.allowed) {
      if (stage.delivery === "pr-gated") {
        setDialog({ kind: "promote", stage });
      } else {
        setError(check.reason);
      }
      return;
    }
    const conf = needsDeployConfirmation(stage, ws);
    if (conf.required) {
      setDialog({ kind: "confirm-deploy", stage, typed: conf.typed });
      return;
    }
    executeDeploy(stage);
  };

  const runResource = async (resourceKey: string) => {
    if (!detail || !activeStage) return;
    const runId = crypto.randomUUID();
    setActiveRunId(runId);
    setBundleBusy(true);
    setConsoleOpen(true);
    setBundleLogs([`Running ${resourceKey} on ${activeStage.label} (${activeStage.target})…`]);
    setError("");
    try {
      const res = await ProjectService.RunResource(detail.entry.id, activeStage.name, resourceKey, runId);
      if (!res.success && !res.cancelled && res.error) setError(res.error);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBundleBusy(false);
      setActiveRunId("");
    }
  };

  const openFolderProject = async () => {
    try {
      const dir = await ProjectService.PickFolder("Open local Databricks project folder");
      if (!dir) return;
      const d = await ProjectService.OpenExistingProject(dir);
      await loadList(d.entry.id);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const selectStage = (stageName: string) => {
    setActiveStageName(stageName);
    if (detail) {
      ProjectService.SetActiveStage(detail.entry.id, stageName).catch(() => {});
    }
  };

  const bindProfile = async (stageName: string, profile: string) => {
    if (!detail) return;
    try {
      await ProjectService.BindStageProfile(detail.entry.id, stageName, profile);
      await loadDetail(detail.entry.id);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const upcomingStage = activeStage ? nextStage(stages, activeStage.name) : undefined;
  const deployCheck = canDirectDeploy(activeStage, activeWs);

  if (summaries.length === 0) {
    return (
      <div className="proj-root">
        <div className="proj-empty-landing">
          <h1>Local Databricks Projects & Promotion</h1>
          <p className="muted">
            Develop notebooks, SQL files, Lakeflow Jobs, and Lakeflow Pipelines locally using your Databricks
            workspaces—then validate, diff, deploy directly to Dev, and promote through GitHub Enterprise / GitHub
            Actions stage gates to Test and Prod.
          </p>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
            <button type="button" className="btn primary" onClick={() => setDialog({ kind: "create" })}>
              ＋ New Databricks Project
            </button>
            <button type="button" className="btn" onClick={openFolderProject}>
              Open Existing Folder / Git Repo
            </button>
          </div>
          {error && <div className="notice error">{error}</div>}
        </div>
        {dialog?.kind === "create" && (
          <CreateProjectDialog
            onClose={() => setDialog(null)}
            onCreated={async (id) => {
              setDialog(null);
              await loadList(id);
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="proj-root">
      {/* Top Project Bar */}
      <div className="proj-header">
        <div className="proj-header-left">
          <select
            className="proj-select"
            aria-label="Active project"
            value={activeId}
            onChange={(e) => setActiveId(e.target.value)}
          >
            {summaries.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} {p.gitBranch ? `(${p.gitBranch})` : ""}
              </option>
            ))}
          </select>
          {detail && (
            <span className="proj-path-chip mono" title={detail.entry.path}>
              {detail.entry.path}
            </span>
          )}
        </div>
        <div className="proj-header-right">
          <button type="button" className="btn small" onClick={() => setDialog({ kind: "create" })}>
            ＋ New Project
          </button>
          <button type="button" className="btn small" onClick={openFolderProject}>
            Open Folder
          </button>
          {detail && (
            <>
              <button
                type="button"
                className="btn small"
                onClick={() => setDialog({ kind: "pipeline", tab: "stages" })}
              >
                ⚙ Stages
              </button>
              <button
                type="button"
                className="btn small"
                onClick={() => setDialog({ kind: "pipeline", tab: "workflow" })}
              >
                {detail.hasWorkflow ? "Actions YAML" : "＋ GitHub Actions"}
              </button>
              <button
                type="button"
                className="btn small"
                title="Unregister project from dbx-desktop (keeps files on disk)"
                onClick={async () => {
                  await ProjectService.RemoveProject(detail.entry.id);
                  await loadList();
                }}
              >
                Remove
              </button>
            </>
          )}
        </div>
      </div>

      {/* Visual Promotion Pipeline Bar */}
      {detail && detail.exists && (
        <div className="proj-pipeline-bar">
          <div className="proj-stages-flow">
            {stages.map((st, idx) => {
              const bound = detail.stageProfiles?.[st.name] ?? "";
              const ws = bound ? wsByProfile.get(bound) : undefined;
              const isSelected = activeStage?.name === st.name;
              const tone = deliveryTone(st.delivery);
              return (
                <div key={st.name} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {idx > 0 && <span className="proj-stage-arrow" aria-hidden="true">→</span>}
                  <div
                    role="button"
                    tabIndex={0}
                    className={`proj-stage-pill${isSelected ? " active" : ""}`}
                    style={{ ["--stage-ws" as string]: ws?.meta.color || "var(--accent)" }}
                    onClick={() => selectStage(st.name)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectStage(st.name);
                      }
                    }}
                  >
                    <span className="proj-stage-dot" aria-hidden="true" />
                    <span className="proj-stage-title">{st.label}</span>
                    <span className={`proj-delivery-tag ${tone}`}>{deliveryLabel(st.delivery)}</span>
                    <select
                      className="proj-profile-select"
                      aria-label={`Workspace profile for ${st.label}`}
                      value={bound}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => bindProfile(st.name, e.target.value)}
                    >
                      <option value="">Bind workspace…</option>
                      {selectableWs.map((w) => (
                        <option key={w.profile.name} value={w.profile.name}>
                          {displayName(w)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              );
            })}
          </div>

          {activeStage && (
            <div className="proj-stage-actions">
              <button
                type="button"
                className="btn small"
                disabled={bundleBusy || !activeProfile}
                onClick={runValidate}
              >
                Validate
              </button>
              {activeProfile && stageConnection.status!=="connected" && <button type="button" className="btn small" disabled={stageConnection.status==="connecting"} onClick={()=>connectWorkspace(activeProfile,true)}>Connect {activeProfile}</button>}
              {enabled("D3") && <button type="button" className="btn small" onClick={()=>setDialog({kind:"compare"})}>Compare</button>}
              {enabled("D2") && <button type="button" className="btn small" disabled={bundleBusy} onClick={()=>setDialog({kind:"tests"})}>Test</button>}
              <button
                type="button"
                className="btn small"
                disabled={bundleBusy || !activeProfile}
                onClick={runPlan}
              >
                Plan / Diff
              </button>
              {activeStage.delivery === "pr-gated" ? (
                <button
                  type="button"
                  className="btn small primary"
                  disabled={bundleBusy}
                  onClick={() => setDialog({ kind: "promote", stage: activeStage })}
                >
                  Promote to {activeStage.label} (PR)
                </button>
              ) : (
                <button
                  type="button"
                  className="btn small primary"
                  disabled={bundleBusy || !deployCheck.allowed}
                  title={deployCheck.reason || `Deploy bundle to ${activeStage.label}`}
                  onClick={() => handleDeployClick(activeStage)}
                >
                  Deploy to {activeStage.label}
                </button>
              )}
              {upcomingStage && activeStage.delivery !== "pr-gated" && (
                <button
                  type="button"
                  className="btn small"
                  disabled={bundleBusy}
                  onClick={() =>
                    upcomingStage.delivery === "pr-gated"
                      ? setDialog({ kind: "promote", stage: upcomingStage })
                      : handleDeployClick(upcomingStage)
                  }
                >
                  Promote → {upcomingStage.label}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {notice && (
        <div style={{ padding: "8px 16px 0" }}>
          <div className="banner">
            <span>{notice}</span>
            <button type="button" className="btn small" onClick={() => setNotice("")}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      {error && (
        <div style={{ padding: "8px 16px 0" }}>
          <div className="notice error" role="alert">
            <span>{error}</span>
            <button type="button" className="btn small" onClick={() => setError("")}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      {detail && !detail.exists ? (
        <div className="proj-empty-landing">
          <h2>Project folder not found</h2>
          <p className="muted mono">{detail.entry.path}</p>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              await ProjectService.RemoveProject(detail.entry.id);
              await loadList();
            }}
          >
            Remove from list
          </button>
        </div>
      ) : detail ? (
        <div className="proj-body">
          {/* Left Sidebar */}
          <aside className="proj-sidebar">
            <div className="proj-side-tabs" role="tablist">
              {(
                [
                  ["files", "Files"],
                  ["resources", "Lakeflow"],
                  ["secrets", "Secrets"],
                  ["git", "Git"],
                  ["ci", "CI / PRs"],
                ] as [SideTab, string][]
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={sideTab === id}
                  className={`proj-side-tab${sideTab === id ? " active" : ""}`}
                  onClick={() => setSideTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="proj-side-scroll">
              {sideTab === "files" && (
                <>
                  <div className="proj-side-toolbar">
                    <span className="muted" style={{ fontSize: 11, fontWeight: 600 }}>
                      FILES
                    </span>
                    <div style={{ display: "flex", gap: 4 }}>
                      {enabled("D4") && <button type="button" className="btn small" onClick={()=>setDialog({kind:"search"})}>Search</button>}
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => setDialog({ kind: "new-file" })}
                      >
                        ＋ New
                      </button>
                      <button
                        type="button"
                        className="btn small"
                        title="Refresh tree"
                        onClick={() => loadDetail(detail.entry.id)}
                      >
                        ↻
                      </button>
                    </div>
                  </div>
                  <FileTree
                    nodes={detail.files ?? []}
                    selectedRelPath={editor?.kind === "file" ? editor.file.relPath : ""}
                    openFolders={openFolders}
                    onToggleFolder={(rel) =>
                      setOpenFolders((m) => ({ ...m, [rel]: !(m[rel] ?? true) }))
                    }
                    onSelectFile={openFileNode}
                  />
                </>
              )}

              {sideTab === "resources" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="proj-side-toolbar">
                    <span className="muted" style={{ fontSize: 11, fontWeight: 600 }}>
                      LAKEFLOW JOBS ({detail.resources.jobs?.length ?? 0})
                    </span>
                    <button type="button" className="btn small" onClick={() => setDialog({ kind: "new-file" })}>
                      ＋ New
                    </button>
                  </div>
                  {(detail.resources.jobs ?? []).map((j) => (
                    <div key={`${j.filePath}:${j.key}`} className="proj-ci-card">
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                        <strong style={{ cursor: "pointer" }} onClick={() => setEditor({ kind: "job", job: j })}>
                          {j.key}
                        </strong>
                        <button
                          type="button"
                          className="btn small"
                          disabled={bundleBusy || !activeProfile || activeSec?.readOnly}
                          onClick={() => runResource(j.key)}
                        >
                          ▶
                        </button>
                      </div>
                      <div className="muted" style={{ fontSize: 11 }}>
                        {j.tasks?.length ?? 0} task(s) · {j.filePath}
                      </div>
                    </div>
                  ))}

                  <div className="proj-side-toolbar" style={{ marginTop: 4 }}>
                    <span className="muted" style={{ fontSize: 11, fontWeight: 600 }}>
                      LAKEFLOW PIPELINES ({detail.resources.pipelines?.length ?? 0})
                    </span>
                  </div>
                  {(detail.resources.pipelines ?? []).map((p) => (
                    <div key={`${p.filePath}:${p.key}`} className="proj-ci-card">
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                        <strong style={{ cursor: "pointer" }} onClick={() => setEditor({ kind: "pipeline", pipeline: p })}>
                          {p.key}
                        </strong>
                        <button
                          type="button"
                          className="btn small"
                          disabled={bundleBusy || !activeProfile || activeSec?.readOnly}
                          onClick={() => runResource(p.key)}
                        >
                          ▶
                        </button>
                      </div>
                      <div className="muted" style={{ fontSize: 11 }}>
                        {p.serverless ? "Serverless" : "Classic"} · {p.libraries?.length ?? 0} source(s)
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {sideTab === "secrets" && (
                <ProjectSecretsPanel
                  projectPath={detail.entry.path}
                  stageLabel={activeStage?.label || activeStage?.name || "Stage"}
                  profile={stageConnection.status==="connected"?activeProfile:""}
                  stageVars={{
                    ...(activeStage?.variables ?? {}),
                    ...(activeStage?.catalog ? { catalog: activeStage.catalog, "stage.catalog": activeStage.catalog } : {}),
                    ...(activeStage?.schema ? { schema: activeStage.schema, "stage.schema": activeStage.schema } : {}),
                  }}
                  readOnly={!!activeSec?.readOnly}
                  canInsert={editor?.kind === "file" && (editor.file.kind === "notebook" || editor.file.kind === "python")}
                  onInsertSnippet={(code) => {
                    if (editor?.kind !== "file") return;
                    if (editor.file.kind === "python") {
                      scriptEditorRef.current?.insert(code, true);
                      setDirty(true);
                    } else if (editor.file.kind === "notebook") {
                      setCells((cur) => {
                        const next = [...cur, newCell(code)];
                        setContent(serializeNotebook(next));
                        return next;
                      });
                      setDirty(true);
                    }
                  }}
                  onNotice={(msg) => setNotice(msg)}
                />
              )}

              {(sideTab === "git" || sideTab === "ci") && (
                <GitHubPanel
                  projectId={detail.entry.id}
                  mode={sideTab}
                  activeStage={stageConnection.status==="connected"?activeStage:undefined}
                  defaultBranch={detail.pipeline.defaultBranch || "main"}
                  hasWorkflow={detail.hasWorkflow}
                  onOpenWorkflowConfig={() => setDialog({ kind: "pipeline", tab: "workflow" })}
                  onPromotePR={() => {
                    const targetStage =
                      stages.find((s) => s.delivery === "pr-gated") ?? activeStage ?? stages[stages.length - 1];
                    if (targetStage) setDialog({ kind: "promote", stage: targetStage });
                  }}
                  onRepoChanged={() => {
                    loadList(detail.entry.id);
                    loadDetail(detail.entry.id);
                  }}
                />
              )}
            </div>
          </aside>

          {/* Center Editor & Bottom Bundle Drawer */}
          <div className="proj-center">
            <div className="proj-editor-body">
              {editor?.kind === "job" ? (
                <JobResourceEditor
                  job={editor.job}
                  availablePipelines={detail.resources.pipelines ?? []}
                  stageLabel={activeStage?.label || "Stage"}
                  canRun={!!activeProfile && !activeSec?.readOnly && !bundleBusy}
                  onRun={runResource}
                  onSave={async (next) => {
                    const updated = await ProjectService.SaveJob(detail.entry.id, next);
                    setDetail(updated);
                    const fresh = updated.resources.jobs?.find((j) => j.key === next.key);
                    if (fresh) setEditor({ kind: "job", job: fresh });
                  }}
                />
              ) : editor?.kind === "pipeline" ? (
                <PipelineResourceEditor
                  pipeline={editor.pipeline}
                  stageLabel={activeStage?.label || "Stage"}
                  canRun={!!activeProfile && !activeSec?.readOnly && !bundleBusy}
                  onRun={runResource}
                  onSave={async (next) => {
                    const updated = await ProjectService.SavePipelineResource(detail.entry.id, next);
                    setDetail(updated);
                    const fresh = updated.resources.pipelines?.find((p) => p.key === next.key);
                    if (fresh) setEditor({ kind: "pipeline", pipeline: fresh });
                  }}
                />
              ) : editor?.kind === "file" ? (
                <div className="proj-editor-split">
                  <div className="proj-editor-main">
                    <div className="proj-editor-head">
                      <div className="proj-header-left">
                        <span className={`proj-kind-pill kind-${editor.file.kind}`}>
                          {fileKindBadge(editor.file.kind)}
                        </span>
                        <strong className="mono">{editor.file.relPath}</strong>
                        {dirty && <span className="badge warn">Unsaved</span>}
                      </div>
                      <div className="proj-header-right">
                        {enabled("D4") && editor.file.kind==="python" && <button className="btn small" onClick={()=>setDialog({kind:"python"})}>Analyze Python</button>}
                        {editor.file.kind === "sql" && (
                          <>
                            <select
                              className="proj-profile-select"
                              style={{ maxWidth: 180 }}
                              value={warehouseId}
                              onChange={(e) => setWarehouseId(e.target.value)}
                              disabled={!activeProfile}
                            >
                              {warehouses.length === 0 && <option value="">No warehouse</option>}
                              {warehouses.map((w) => (
                                <option key={w.id} value={w.id}>
                                  {w.name} ({w.state})
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="btn small primary"
                              disabled={sqlRunning || !activeProfile || !warehouseId}
                              onClick={() => executeSQL(sqlEditorRef.current?.runTarget() || content)}
                            >
                              {sqlRunning ? "Running…" : `▶ Run on ${activeStage?.label ?? "Stage"}`}
                            </button>
                          </>
                        )}
                        {(editor.file.kind === "notebook" || editor.file.kind === "python") && (
                          <>
                            <select
                              className="proj-profile-select"
                              style={{ maxWidth: 180 }}
                              value={computeId}
                              onChange={(e) => setComputeId(e.target.value)}
                              disabled={!activeProfile}
                            >
                              <option value="serverless">Serverless</option>
                              {clusters.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.name} ({c.state})
                                </option>
                              ))}
                            </select>
                            {editor.file.kind === "python" && (
                              <button
                                type="button"
                                className="btn small primary"
                                disabled={!activeProfile}
                                onClick={() =>
                                  runPythonCode("script", scriptEditorRef.current?.runTarget() || content)
                                }
                              >
                                ▶ Run on {activeStage?.label ?? "Stage"}
                              </button>
                            )}
                          </>
                        )}
                        {activeProfile &&
                          (editor.file.kind === "sql" ||
                            editor.file.kind === "notebook" ||
                            editor.file.kind === "python") &&
                          activeSec?.genieMode !== "disabled" && (
                            <button
                              type="button"
                              className={`btn small${genieOpen ? " primary" : ""}`}
                              onClick={() => setGenieOpen((v) => !v)}
                            >
                              <GenieIcon /> Genie
                            </button>
                          )}
                        <button
                          type="button"
                          className="btn small primary"
                          disabled={!dirty}
                          onClick={saveCurrentFile}
                        >
                          Save
                        </button>
                      </div>
                    </div>

                    {activeStage && (editor.file.kind === "sql" || editor.file.kind === "notebook") && (
                      <div className="proj-var-strip">
                        <span>
                          Target: <strong>{activeStage.label}</strong> (
                          <code className="mono">{activeProfile || "unbound"}</code>)
                        </span>
                        {activeStage.catalog && (
                          <span className="muted">
                            catalog=<code className="mono">{activeStage.catalog}</code>
                          </span>
                        )}
                        {activeStage.schema && (
                          <span className="muted">
                            schema=<code className="mono">{activeStage.schema}</code>
                          </span>
                        )}
                        {sqlVarsPreview && sqlVarsPreview.subs.length > 0 && (
                          <span className="muted">Substituted: {sqlVarsPreview.subs.join(", ")}</span>
                        )}
                      </div>
                    )}

                    {editor.file.kind === "sql" ? (
                      <>
                        <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
                          <Editor
                            completion={completion}
                            ref={sqlEditorRef}
                            docKey={editor.file.absPath}
                            initial={editor.file.content}
                            onChange={(_k, next) => {
                              setContent(next);
                              setDirty(true);
                            }}
                            onRun={() => executeSQL(sqlEditorRef.current?.runTarget() || content)}
                            onFormat={async () => {
                              try {
                                await sqlEditorRef.current?.format();
                              } catch (e) {
                                setError(errorText(e));
                              }
                            }}
                          />
                        </div>
                        {sqlResult && (
                          <div className="proj-sql-results">
                            <div className="proj-console-head">
                              <span>
                                {sqlResult.error
                                  ? "Query failed"
                                  : `${sqlResult.rows?.length ?? 0} row(s) · ${sqlResult.durationMs} ms`}
                              </span>
                              <button type="button" className="exp-inline-link" onClick={() => setSqlResult(null)}>
                                Clear
                              </button>
                            </div>
                            {sqlResult.error ? (
                              <div className="notice error" style={{ margin: 10 }}>
                                {sqlResult.error}
                              </div>
                            ) : (
                              <div style={{ flex: 1, minHeight: 0 }}>
                                <ResultsGrid columns={sqlResult.columns ?? []} rows={sqlResult.rows ?? []} />
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    ) : editor.file.kind === "notebook" ? (
                      <div className="proj-nb-scroll">
                        {cells.map((cell, idx) => (
                          <div key={cell.id} className="proj-nb-cell">
                            <div className="proj-nb-cell-head">
                              <span className="muted">Cell {idx + 1}</span>
                              <div style={{ display: "flex", gap: 6 }}>
                                <button
                                  type="button"
                                  className="btn small"
                                  disabled={!activeProfile}
                                  onClick={() => runPythonCode(cell.id, cell.source)}
                                >
                                  ▶ Run
                                </button>
                                <button
                                  type="button"
                                  className="btn small"
                                  onClick={() => {
                                    const next = [...cells];
                                    next.splice(idx + 1, 0, newCell(""));
                                    setCells(next);
                                    setDirty(true);
                                  }}
                                >
                                  ＋ Cell
                                </button>
                              </div>
                            </div>
                            <CellEditor
                              completion={completion}
                              initial={cell.source}
                              onChange={(src) => {
                                setCells((cur) => cur.map((c) => (c.id === cell.id ? { ...c, source: src } : c)));
                                setDirty(true);
                              }}
                              onRun={() => runPythonCode(cell.id, cell.source)}
                              onRunAdvance={() => runPythonCode(cell.id, cell.source)}
                              onLeave={() => {}}
                              onFocus={() => {}}
                            />
                            {cellRuns[cell.id] && (
                              <CellOutput
                                run={cellRuns[cell.id]}
                                onCancel={() => NotebookService.CancelCell(cellRuns[cell.id].runId)}
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    ) : editor.file.kind === "python" ? (
                      <>
                        <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
                          <ScriptEditor
                            ref={scriptEditorRef}
                            docKey={editor.file.absPath}
                            initial={editor.file.content}
                            onChange={(_k, next) => {
                              setContent(next);
                              setDirty(true);
                            }}
                            onRun={() => runPythonCode("script", scriptEditorRef.current?.runTarget() || content)}
                          />
                        </div>
                        {cellRuns["script"] && (
                          <div className="proj-sql-results" style={{ overflow: "auto", padding: 8 }}>
                            <CellOutput
                              run={cellRuns["script"]}
                              onCancel={() => NotebookService.CancelCell(cellRuns["script"].runId)}
                            />
                          </div>
                        )}
                      </>
                    ) : (
                      <textarea
                        className="proj-code-area"
                        value={content}
                        onChange={(e) => {
                          setContent(e.target.value);
                          setDirty(true);
                        }}
                      />
                    )}
                  </div>

                  {genieOpen && activeProfile && activeWs && (
                    <GeniePanel
                      surface={editor.file.kind === "sql" ? "sql" : "notebook"}
                      profile={activeProfile}
                      workspaceName={displayName(activeWs)}
                      isProd={activeWs.meta.prod}
                      readOnly={activeSec?.readOnly}
                      defaultMode={activeSec?.genieMode === "ask" || activeWs.meta.prod ? "ask" : "edit"}
                      docKey={editor.file.absPath}
                      fileName={editor.file.name}
                      contextBadges={[
                        { label: `Stage: ${activeStage?.label ?? ""}` },
                        { label: editor.file.relPath },
                      ]}
                      getContext={async () => ({
                        filePath: editor.file.absPath,
                        fileName: editor.file.name,
                        activeContent:
                          editor.file.kind === "notebook" ? serializeNotebook(cells) : content,
                      })}
                      onFileUpdated={(_p, updatedText) => {
                        setContent(updatedText);
                        if (editor.file.kind === "notebook") {
                          setCells(parseNotebook(updatedText));
                        }
                        setDirty(false);
                      }}
                      onClose={() => setGenieOpen(false)}
                    />
                  )}
                </div>
              ) : (
                <div className="proj-empty-landing">
                  <h2>{detail.entry.name}</h2>
                  <p className="muted">
                    Select any notebook, SQL file, Lakeflow Job, or Lakeflow Pipeline from the sidebar—or validate,
                    plan, deploy, and promote across your configured stages above.
                  </p>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
                    <button type="button" className="btn small primary" onClick={() => setDialog({ kind: "new-file" })}>
                      ＋ New Asset
                    </button>
                    <button type="button" className="btn small" onClick={() => setSideTab("resources")}>
                      Lakeflow Jobs & Pipelines ({(detail.resources.jobs?.length ?? 0) + (detail.resources.pipelines?.length ?? 0)})
                    </button>
                    <button type="button" className="btn small" onClick={() => setSideTab("git")}>
                      Git & Diff
                    </button>
                    <button type="button" className="btn small" onClick={() => setSideTab("ci")}>
                      GitHub Actions & PRs
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Bottom Bundle Plan & Streaming Output Drawer */}
            <div className={`proj-console${consoleOpen ? "" : " collapsed"}`}>
              <div className="proj-console-head">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    type="button"
                    className="exp-inline-link"
                    onClick={() => setConsoleOpen((v) => !v)}
                  >
                    {consoleOpen ? "▾" : "▸"} Bundle Plan & Deployment Output
                  </button>
                  {bundleBusy && <span className="badge warn">Running…</span>}
                  {validation && !bundleBusy && (
                    <span className={`badge ${validation.valid ? "ok" : "prod"}`}>
                      {validation.valid ? "Valid" : "Invalid"}
                    </span>
                  )}
                  {plan && !bundleBusy && (
                    <span className="muted">{plan.summary || plan.error}</span>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  {bundleBusy && activeRunId && (
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => ProjectService.CancelBundleRun(activeRunId)}
                    >
                      Cancel
                    </button>
                  )}
                  {bundleLogs.length > 0 && (
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => {
                        setBundleLogs([]);
                        setPlan(null);
                        setValidation(null);
                      }}
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
              {consoleOpen && (
                <div className="proj-console-body">
                  {plan && plan.changes && plan.changes.length > 0 && (
                    <table className="proj-plan-table">
                      <thead>
                        <tr>
                          <th>Action</th>
                          <th>Resource</th>
                          <th>Details</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plan.changes.map((ch, idx) => (
                          <tr key={idx}>
                            <td>
                              <span className={`proj-act-badge ${ch.action}`}>{ch.action}</span>
                            </td>
                            <td className="mono">
                              {ch.resourceType}.{ch.resourceKey}
                            </td>
                            <td>{ch.summary}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {validation && (validation.errors?.length ?? 0) > 0 && (
                    <div className="notice error">
                      {(validation.errors ?? []).join(" · ")}
                    </div>
                  )}
                  {bundleLogs.length > 0 ? (
                    <pre className="proj-log-pre">{bundleLogs.join("\n")}</pre>
                  ) : (
                    <div className="muted">
                      Run Validate, Plan / Diff, or Deploy to inspect Databricks Asset Bundle output here.
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* Dialogs */}
      {dialog?.kind === "create" && (
        <CreateProjectDialog
          onClose={() => setDialog(null)}
          onCreated={async (id) => {
            setDialog(null);
            await loadList(id);
          }}
        />
      )}

      {dialog?.kind === "pipeline" && detail && (
        <PipelineConfigDialog
          projectId={detail.entry.id}
          pipeline={detail.pipeline}
          initialTab={dialog.tab}
          onClose={() => setDialog(null)}
          onSaved={() => {
            loadDetail(detail.entry.id);
            loadList(detail.entry.id);
          }}
        />
      )}

      {dialog?.kind === "promote" && detail && (
        <PromotePRDialog
          projectId={detail.entry.id}
          projectName={detail.entry.name}
          stage={dialog.stage}
          defaultBranch={detail.pipeline.defaultBranch || "main"}
          currentBranch={currentBranch}
          onClose={() => setDialog(null)}
          onPromoted={() => {
            loadDetail(detail.entry.id);
            setSideTab("ci");
          }}
        />
      )}

      {dialog?.kind === "new-file" && detail && (
        <NewProjectFileDialog
          onClose={() => setDialog(null)}
          onCreateFile={async (rel, kind) => {
            const fc = await ProjectService.CreateFile(detail.entry.id, rel, kind);
            await loadDetail(detail.entry.id);
            openFileContent(fc);
          }}
          onCreateJob={async (key) => {
            const updated = await ProjectService.SaveJob(detail.entry.id, {
              key,
              filePath: `resources/${key}.job.yml`,
              name: `[${"${bundle.target}"}] ${key}`,
              maxConcurrentRuns: 1,
              pauseStatus: "PAUSED",
              tasks: [
                {
                  taskKey: "main_task",
                  kind: "notebook",
                  path: "../src/notebooks/explore.py",
                  environmentKey: "default",
                  dependsOn: [],
                  parameters: {},
                },
              ],
            });
            setDetail(updated);
            const created = updated.resources.jobs?.find((j) => j.key === key);
            if (created) setEditor({ kind: "job", job: created });
          }}
          onCreatePipeline={async (key) => {
            const updated = await ProjectService.SavePipelineResource(detail.entry.id, {
              key,
              filePath: `resources/${key}.pipeline.yml`,
              name: `[${"${bundle.target}"}] ${key}`,
              catalog: "${var.catalog}",
              schema: "${var.schema}",
              serverless: true,
              channel: "CURRENT",
              libraries: [{ kind: "file", path: "../src/sql/pipeline_transform.sql" }],
            });
            setDetail(updated);
            const created = updated.resources.pipelines?.find((p) => p.key === key);
            if (created) setEditor({ kind: "pipeline", pipeline: created });
          }}
        />
      )}

      {dialog?.kind==="compare" && detail && <CompareDialog detail={detail} workspaces={selectableWs} active={activeStageName} onClose={()=>setDialog(null)}/>}
      {dialog?.kind==="python" && <PythonDialog source={content} editor={scriptEditorRef.current} onClose={()=>setDialog(null)}/>}
      {dialog?.kind==="search" && detail && <SearchDialog projectId={detail.entry.id} dirty={dirty}
        onClose={()=>setDialog(null)} onChange={()=>{setEditor(null);loadDetail(detail.entry.id);}}
        onOpen={path=>{
          setDialog(null);
          ProjectService.ReadFile(detail.entry.id,path).then(openFileContent).catch(e=>setError(errorText(e)));
        }}/>}
      {dialog?.kind === "tests" && detail && activeStage && (
        <ChecksDialog detail={detail} stage={activeStage.name} profile={activeProfile} onClose={()=>setDialog(null)}/>
      )}

      {dialog?.kind === "confirm-deploy" && (
        <ConfirmDialog
          title={`Deploy to ${dialog.stage.label}?`}
          confirmLabel={`Deploy to ${dialog.stage.label}`}
          danger={dialog.typed}
          requireText={dialog.typed ? dialog.stage.target : undefined}
          onClose={() => setDialog(null)}
          onConfirm={() => {
            const st = dialog.stage;
            setDialog(null);
            executeDeploy(st);
          }}
        >
          <p>
            This will run <code className="mono">databricks bundle deploy -t {dialog.stage.target}</code> against
            workspace profile <code className="mono">{detail?.stageProfiles?.[dialog.stage.name] ?? ""}</code>.
          </p>
        </ConfirmDialog>
      )}

      {dialog?.kind === "confirm-sql" && (
        <ConfirmDialog
          title={`Run ${dialog.risk} SQL on ${activeStage?.label ?? "workspace"}?`}
          confirmLabel="Run SQL"
          danger={dialog.typed}
          requireText={dialog.typed ? activeProfile : undefined}
          onClose={() => setDialog(null)}
          onConfirm={() => {
            const stmt = dialog.statement;
            setDialog(null);
            executeSQL(stmt, true);
          }}
        >
          <p>
            You are about to run a <strong>{dialog.risk}</strong> SQL statement against{" "}
            <code className="mono">{activeProfile}</code>.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
