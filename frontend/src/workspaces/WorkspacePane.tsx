import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { Completion, Workspace } from "../../bindings/dbx-desktop";
import { useCapabilities } from "../access/useCapabilities";
import type { HomeActions } from "../shared/PerspectiveHome";
import { sameIdentity, type ResourceRef } from "../shared/resource";
import { displayName } from "../lib";
import { Overview } from "../Overview";
import { connectWorkspace, markConnectionError, useWorkspaceConnection } from "./connectionStore";
import { effectiveSecurity, isViewVisible, type WorkspaceView } from "./model";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

const JobsView = lazy(() => import("../jobs/JobsView").then((m) => ({ default: m.JobsView })));
const DataExplorer = lazy(() => import("../data/DataExplorer").then((m) => ({ default: m.DataExplorer })));
const InsightsView = lazy(() => import("../insights/InsightsView").then((m) => ({ default: m.InsightsView })));
const NotebookView = lazy(() => import("../notebook/NotebookView").then((m) => ({ default: m.NotebookView })));
const SecretsView = lazy(() => import("../secrets/SecretsView").then((m) => ({ default: m.SecretsView })));
const SqlView = lazy(() => import("../sql/SqlView").then((m) => ({ default: m.SqlView })));
const VolumesView = lazy(() => import("../volumes/VolumesView").then((m) => ({ default: m.VolumesView })));

const VIEW_FALLBACK = <div className="empty" role="status">Loading view…</div>;

export interface WorkspacePaneProps {
  workspace: Workspace;
  target?: ResourceRef;
  onOpenResource: (ref: ResourceRef) => void;
  onOpenProjects: (projectId?: string) => void;
  onOpenOperations: () => void;
  onOpenSqlFile: (ws: Workspace, f: { path: string; name: string }) => void;
  onBack?: () => void;
  workspaces: Workspace[];
  slot: "primary" | "split" | "hidden";
  otherPaneProfile?: string;
  isSplitActive: boolean;
  canSplit?: boolean;
  showSessionBar?: boolean;
  showHidden?: boolean;
  sidebarCollapsed?: boolean;
  view: WorkspaceView;
  authEpoch: number;
  completion: Completion | null;
  sqlDraft: { id: string; profile: string; sql: string } | null;
  volumeTarget: { id: string; profile: string; path: string } | null;
  onChangeView: (ws: Workspace, view: WorkspaceView) => void;
  onSwitchWorkspace: (slot: "primary" | "split" | "hidden", target: Workspace) => void;
  onOpenInSplit?: (ws: Workspace) => void;
  onToggleSplit?: () => void;
  onExpandSidebar?: () => void;
  onAddWorkspace?: () => void;
  onConfigure: (ws: Workspace) => void;
  onSignIn: (ws: Workspace) => void;
  onOpenSearch: (profile: string) => void;
  onOpenInSQL: (ws: Workspace, sql: string) => void;
  onOpenVolume: (ws: Workspace, path: string) => void;
  onGraduateFile?: (req: { path: string; name: string; kind: "sql" | "notebook" | "python" }) => void;
  onSwapPanes?: () => void;
  onCloseSplit?: () => void;
  onFocusPane?: (profile: string) => void;
}

export const WorkspacePane = memo(function WorkspacePane(props: WorkspacePaneProps) {
  const { workspace: ws, slot, view, authEpoch, onChangeView } = props;
  const profile = ws.profile.name;
  const visible = slot !== "hidden";
  const conn = useWorkspaceConnection(profile);
  const connected = conn.status === "connected";
  const capabilities = useCapabilities(connected ? profile : undefined, authEpoch, conn.user);
  const [workbook, setWorkbook] = useState<{ id: string; path: string }>();
  const [source, setSource] = useState<{ id: string; path: string }>();
  const [upload, setUpload] = useState<{ id: string; path: string }>();
  const [search, setSearch] = useState<{ id: string; term: string }>();
  const [run, setRun] = useState<ResourceRef>();
  const [returnView, setReturnView] = useState<WorkspaceView>("overview");
  const caps = capabilities.caps;
  const verified = connected && caps && !caps.authError && caps.user === conn.user;

  const changeView = useCallback((next: WorkspaceView) => onChangeView(ws, next), [onChangeView, ws]);

  useEffect(() => {
    if (
      connected &&
      caps &&
      !capabilities.loading &&
      ((caps.user && conn.user !== caps.user) ||
        (caps.authError && /unauthorized|expired|401|invalid_grant/i.test(caps.authError)))
    ) {
      markConnectionError(profile, "Your identity changed or expired. Sign in to reconnect.", true);
    }
  }, [caps, connected, conn.user, profile, capabilities.loading]);
  const principal = JSON.stringify([profile, authEpoch, conn.user, ws.profile.host]);
  useEffect(() => {
    setWorkbook(undefined);
    setSource(undefined);
    setUpload(undefined);
    setSearch(undefined);
    setRun(undefined);
  }, [principal]);
  const identity = JSON.stringify([profile, authEpoch, caps?.workspaceId, conn.user]);
  const { has } = capabilities;

  const sec = effectiveSecurity(ws.meta);

  const canJobs = isViewVisible(ws, "jobs", has);
  const openRun = useMemo(
    () =>
      canJobs && verified && caps.workspaceId
        ? (id: string) => {
            setRun({ kind: "run", id, profile, user: conn.user, workspaceId: caps.workspaceId });
            setReturnView(view);
            changeView("jobs");
          }
        : undefined,
    [canJobs, verified, caps?.workspaceId, profile, conn.user, view, changeView],
  );
  const canData = isViewVisible(ws, "data", has);
  const canSQL = isViewVisible(ws, "sql", has);
  const canNotebooks = isViewVisible(ws, "notebooks", has);
  const canVolumes = isViewVisible(ws, "volumes", has);
  const canSecrets = isViewVisible(ws, "secrets", has);
  const canInsights = isViewVisible(ws, "insights", has);

  // Track which heavy views have been opened for this workspace so results and
  // sessions survive switching tabs within the workspace.
  const [openedViews, setOpenedViews] = useState<Record<WorkspaceView, boolean>>(() => ({
    overview: true,
    jobs: view === "jobs",
    data: view === "data",
    sql: view === "sql",
    notebooks: view === "notebooks",
    volumes: view === "volumes",
    secrets: view === "secrets",
    insights: view === "insights",
  }));

  useEffect(() => {
    setOpenedViews((cur) => (cur[view] ? cur : { ...cur, [view]: true }));
  }, [view]);

  // Leave a view that became hidden by preference or missing permissions.
  useEffect(() => {
    if (
      (view === "jobs" && !canJobs) ||
      (view === "data" && !canData) ||
      (view === "sql" && !canSQL) ||
      (view === "notebooks" && !canNotebooks) ||
      (view === "volumes" && !canVolumes) ||
      (view === "secrets" && !canSecrets) ||
      (view === "insights" && connected && !!caps && !canInsights)
    ) {
      changeView("overview");
    }
  }, [
    view,
    canJobs,
    canData,
    canSQL,
    canNotebooks,
    canVolumes,
    canSecrets,
    canInsights,
    connected,
    caps,
    changeView,
  ]);

  const handleOpenInSQL = useCallback((sql: string) => props.onOpenInSQL(ws, sql), [props.onOpenInSQL, ws]);
  const handleOpenVolume = useCallback((path: string) => props.onOpenVolume(ws, path), [props.onOpenVolume, ws]);
  const handleSwitchWorkspace = useCallback(
    (target: Workspace) => props.onSwitchWorkspace(slot, target),
    [props.onSwitchWorkspace, slot],
  );
  const handleSearchAll = useMemo(
    () =>
      canData
        ? (term: string) => {
            setSearch({ id: crypto.randomUUID(), term });
            changeView("data");
          }
        : undefined,
    [canData, changeView],
  );
  const handleOpenNotebook = useMemo(
    () =>
      canNotebooks
        ? (path: string) => {
            setSource({ id: crypto.randomUUID(), path });
            changeView("notebooks");
          }
        : undefined,
    [canNotebooks, changeView],
  );
  const handleImport = useMemo(
    () =>
      canData
        ? (path: string) => {
            setUpload({ id: crypto.randomUUID(), path });
            changeView("data");
          }
        : undefined,
    [canData, changeView],
  );
  const handleJobsBack = useMemo(
    () => props.onBack ?? (() => changeView(returnView)),
    [props.onBack, changeView, returnView],
  );

  const overviewActions = useMemo<HomeActions>(
    () => ({
      view: changeView,
      openResource: props.onOpenResource,
      projects: props.onOpenProjects,
      operations: props.onOpenOperations,
      sql: (f) => props.onOpenSqlFile(ws, f),
      workbook: (path) => {
        setWorkbook({ id: crypto.randomUUID(), path });
        changeView("sql");
      },
    }),
    [changeView, props.onOpenResource, props.onOpenProjects, props.onOpenOperations, props.onOpenSqlFile, ws],
  );

  const flushActive = view !== "overview";
  const isMac = navigator.userAgent.includes("Mac");

  return (
    <section
      className={`ws-pane${slot === "primary" ? " slot-primary" : slot === "split" ? " slot-split" : ""}`}
      hidden={!visible}
      style={{ ["--ws" as string]: ws.meta.color || "var(--border)" }}
      aria-label={`${displayName(ws)} workspace`}
      onMouseDown={() => {
        if (slot === "split") props.onFocusPane?.(profile);
      }}
    >
      <header
        className={`identity${sec.highlightBanner ? " banner-highlight" : ""}${!props.showSessionBar ? " is-top" : ""}`}
      >
        <div className="ws-identity-left">
          {slot === "primary" && props.sidebarCollapsed && props.onExpandSidebar && (
            <button
              type="button"
              className="btn small ws-pane-icon-btn"
              title={`Show sidebar (${isMac ? "⌘B" : "Ctrl+B"})`}
              aria-label="Show workspace sidebar"
              onClick={props.onExpandSidebar}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
                <path d="M6 2.5v11" stroke="currentColor" strokeWidth="1.3" />
                <path
                  d="M9.5 6.5 11.3 8 9.5 9.5"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          <WorkspaceSwitcher
            workspace={ws}
            workspaces={props.workspaces}
            slot={slot === "split" ? "split" : "primary"}
            otherPaneProfile={props.otherPaneProfile}
            showHidden={props.showHidden}
            onSelect={handleSwitchWorkspace}
            onOpenInSplit={slot === "primary" ? props.onOpenInSplit : undefined}
            onConfigure={props.onConfigure}
            onAddWorkspace={props.onAddWorkspace}
          />
        </div>

        <div className="views" role="tablist" aria-label={`${displayName(ws)} views`}>
          <button role="tab" aria-selected={view === "overview"} onClick={() => changeView("overview")}>
            Overview
          </button>
          {canJobs && (
            <button role="tab" aria-selected={view === "jobs"} onClick={() => changeView("jobs")}>
              Jobs &amp; Pipelines
            </button>
          )}
          {canData && (
            <button role="tab" aria-selected={view === "data"} onClick={() => changeView("data")}>
              Data Explorer
            </button>
          )}
          {canSQL && (
            <button role="tab" aria-selected={view === "sql"} onClick={() => changeView("sql")}>
              SQL
            </button>
          )}
          {canNotebooks && (
            <button role="tab" aria-selected={view === "notebooks"} onClick={() => changeView("notebooks")}>
              Notebooks
            </button>
          )}
          {canVolumes && (
            <button role="tab" aria-selected={view === "volumes"} onClick={() => changeView("volumes")}>
              Volumes
            </button>
          )}
          {canSecrets && (
            <button role="tab" aria-selected={view === "secrets"} onClick={() => changeView("secrets")}>
              Secrets
            </button>
          )}
          {canInsights && (
            <button role="tab" aria-selected={view === "insights"} onClick={() => changeView("insights")}>
              Insights
            </button>
          )}
        </div>

        <div className="ws-identity-right">
          {conn.status === "disconnected" && (
            <button
              type="button"
              className="btn small"
              title="Connect to this workspace"
              onClick={() => connectWorkspace(profile, true)}
            >
              Connect
            </button>
          )}
          {slot === "primary" && !props.isSplitActive && (
            <button
              type="button"
              className="btn small qs-trigger"
              title={`Quick jump to workspaces & scratchpads (${isMac ? "Cmd+K" : "Ctrl+K"})`}
              onClick={() => props.onOpenSearch(profile)}
            >
              Jump <span className="keys">{isMac ? "⌘K" : "Ctrl+K"}</span>
            </button>
          )}
          {slot === "primary" && props.canSplit && !props.showSessionBar && props.onToggleSplit && (
            <button
              type="button"
              className={`btn small ws-pane-icon-btn${props.isSplitActive ? " active" : ""}`}
              title={props.isSplitActive ? "Close side-by-side split view" : "Compare two workspaces side-by-side"}
              aria-label={props.isSplitActive ? "Close split view" : "Split view"}
              onClick={props.onToggleSplit}
            >
              ◫
            </button>
          )}
          <button
            type="button"
            className="btn small ws-pane-icon-btn"
            title="Configure workspace"
            aria-label={`Configure ${displayName(ws)}`}
            onClick={() => props.onConfigure(ws)}
          >
            ⚙
          </button>
          {slot === "split" && (
            <>
              <button
                type="button"
                className="btn small ws-pane-icon-btn"
                title="Swap left and right workspaces"
                aria-label="Swap panes"
                onClick={props.onSwapPanes}
              >
                ⇄
              </button>
              <button
                type="button"
                className="btn small ws-pane-icon-btn"
                title="Close split pane"
                aria-label="Close split pane"
                onClick={props.onCloseSplit}
              >
                ×
              </button>
            </>
          )}
        </div>
      </header>

      {!connected ? (
        <div className="content">
          <div className="page">
            <h1>{displayName(ws)}</h1>
            <p role="status">
              {conn.error || (conn.status === "connecting" ? "Connecting…" : "This workspace is offline.")}
            </p>
            {conn.status !== "connecting" && (
              <button className="btn primary" onClick={() => connectWorkspace(profile, true)}>
                Connect
              </button>
            )}
            {conn.status === "expired" && (
              <button className="btn" onClick={() => props.onSignIn(ws)}>
                Sign in
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          {(view === "data" || view === "jobs") && !verified && (
            <div className="content">
              <div className="empty" role="status">
                {capabilities.loading
                  ? "Checking your access…"
                  : caps?.authError || capabilities.error || "Reconnect to verify the signed-in user."}
                {!capabilities.loading && (
                  <button className="btn" onClick={capabilities.recheck}>
                    Retry
                  </button>
                )}
              </div>
            </div>
          )}
          {openedViews.jobs && canJobs && verified && (
            <div key={"jobs" + identity} className="content" hidden={view !== "jobs"}>
              <Suspense fallback={VIEW_FALLBACK}>
                <JobsView
                  workspace={ws}
                  visible={visible && view === "jobs"}
                  target={
                    props.target && sameIdentity(props.target, caps)
                      ? props.target
                      : run && sameIdentity(run, caps)
                        ? run
                        : undefined
                  }
                  onBack={handleJobsBack}
                  onOpenNotebook={handleOpenNotebook}
                />
              </Suspense>
            </div>
          )}
          {openedViews.data && canData && verified && (
            <div key={"data" + identity} className="content" hidden={view !== "data"}>
              <Suspense fallback={VIEW_FALLBACK}>
                <DataExplorer
                  onOpenRun={openRun}
                  importPath={upload?.path}
                  importId={upload?.id}
                  workspace={ws}
                  visible={visible && view === "data"}
                  search={search?.term}
                  searchId={search?.id}
                  target={props.target && sameIdentity(props.target, caps) ? props.target : undefined}
                  onOpenInSQL={handleOpenInSQL}
                />
              </Suspense>
            </div>
          )}
          {openedViews.sql && canSQL && (
            <div key={`sql:${principal}`} className="content flush" hidden={view !== "sql"}>
              <Suspense fallback={VIEW_FALLBACK}>
                <SqlView
                  workbookRequest={workbook}
                  workspace={ws}
                  visible={visible && view === "sql"}
                  authEpoch={authEpoch}
                  includeVolumes={canVolumes}
                  openRequest={
                    props.completion?.kind === "sql" && props.completion.profile === profile ? props.completion : null
                  }
                  onSearchAll={handleSearchAll}
                  draftQuery={props.sqlDraft?.profile === profile ? props.sqlDraft : null}
                  onOpenVolume={canVolumes ? handleOpenVolume : undefined}
                  onGraduateFile={props.onGraduateFile}
                />
              </Suspense>
            </div>
          )}

          {openedViews.notebooks && canNotebooks && (
            <div key={`nb:${principal}`} className="content flush" hidden={view !== "notebooks"}>
              <Suspense fallback={VIEW_FALLBACK}>
                <NotebookView
                  sourceRequest={source}
                  workspace={ws}
                  visible={visible && view === "notebooks"}
                  authEpoch={authEpoch}
                  includeVolumes={canVolumes}
                  includeSecrets={canSecrets}
                  openRequest={
                    props.completion?.kind === "notebooks" && props.completion.profile === profile
                      ? props.completion
                      : null
                  }
                  onOpenVolume={canVolumes ? handleOpenVolume : undefined}
                  onGraduateFile={props.onGraduateFile}
                />
              </Suspense>
            </div>
          )}

          {openedViews.volumes && canVolumes && (
            <div key={`vol:${principal}`} className="content flush" hidden={view !== "volumes"}>
              <Suspense fallback={VIEW_FALLBACK}>
                <VolumesView
                  onImport={handleImport}
                  workspace={ws}
                  visible={visible && view === "volumes"}
                  authEpoch={authEpoch}
                  openPath={props.volumeTarget?.profile === profile ? props.volumeTarget : null}
                  onOpenInSQL={handleOpenInSQL}
                />
              </Suspense>
            </div>
          )}

          {openedViews.secrets && canSecrets && (
            <div key={`sec:${principal}`} className="content flush" hidden={view !== "secrets"}>
              <Suspense fallback={VIEW_FALLBACK}>
                <SecretsView workspace={ws} visible={visible && view === "secrets"} authEpoch={authEpoch} />
              </Suspense>
            </div>
          )}

          {view === "insights" && canInsights && (
            <div key={`ins:${principal}`} className="content flush">
              <Suspense fallback={VIEW_FALLBACK}>
                <InsightsView
                  workspace={ws}
                  capabilities={capabilities}
                  visible={visible}
                  onOpenInSQL={handleOpenInSQL}
                />
              </Suspense>
            </div>
          )}

          <div className="content" hidden={flushActive}>
            <Overview
              actions={overviewActions}
              visible={visible && view === "overview"}
              onOpenRun={openRun}
              key={principal}
              workspace={ws}
              authEpoch={authEpoch}
              capabilities={capabilities}
              onSignIn={props.onSignIn}
              onConfigure={props.onConfigure}
            />
          </div>
        </>
      )}
    </section>
  );
});
