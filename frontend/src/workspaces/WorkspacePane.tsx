import { useEffect, useState } from "react";
import type { Completion, Workspace } from "../../bindings/dbx-desktop";
import { useCapabilities } from "../access/useCapabilities";
import type { HomeActions } from "../shared/PerspectiveHome";
import { JobsView } from "../jobs/JobsView";
import { DataExplorer } from "../data/DataExplorer";
import { sameIdentity, type ResourceRef } from "../shared/resource";
import { InsightsView } from "../insights/InsightsView";
import { displayName } from "../lib";
import { NotebookView } from "../notebook/NotebookView";
import { Overview } from "../Overview";
import { SecretsView } from "../secrets/SecretsView";
import { SqlView } from "../sql/SqlView";
import { VolumesView } from "../volumes/VolumesView";
import { connectWorkspace, markConnectionError, useWorkspaceConnection } from "./connectionStore";
import { effectiveSecurity, isViewVisible, type WorkspaceView } from "./model";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

export interface WorkspacePaneProps {
  workspace: Workspace;
  target?: ResourceRef;
  actions: HomeActions;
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
  onChangeView: (view: WorkspaceView) => void;
  onSwitchWorkspace: (ws: Workspace) => void;
  onOpenInSplit?: (ws: Workspace) => void;
  onToggleSplit?: () => void;
  onExpandSidebar?: () => void;
  onAddWorkspace?: () => void;
  onConfigure: (ws: Workspace) => void;
  onSignIn: (ws: Workspace) => void;
  onOpenSearch: () => void;
  onOpenInSQL: (sql: string) => void;
  onOpenVolume: (path: string) => void;
  onGraduateFile?: (req: { path: string; name: string; kind: "sql" | "notebook" | "python" }) => void;
  onSwapPanes?: () => void;
  onCloseSplit?: () => void;
  onFocusPane?: () => void;
}

export function WorkspacePane(props: WorkspacePaneProps) {
  const { workspace: ws, slot, view, authEpoch } = props;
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
  const openRun =
    canJobs && verified && caps.workspaceId
      ? (id: string) => {
          setRun({ kind: "run", id, profile, user: conn.user, workspaceId: caps.workspaceId });
          setReturnView(view);
          props.onChangeView("jobs");
        }
      : undefined;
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
      props.onChangeView("overview");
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
    props.onChangeView,
  ]);

  const flushActive = view !== "overview";
  const isMac = navigator.userAgent.includes("Mac");

  return (
    <section
      className={`ws-pane${slot === "primary" ? " slot-primary" : slot === "split" ? " slot-split" : ""}`}
      hidden={!visible}
      style={{ ["--ws" as string]: ws.meta.color || "var(--border)" }}
      aria-label={`${displayName(ws)} workspace`}
      onMouseDown={() => {
        if (slot === "split") props.onFocusPane?.();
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
            onSelect={props.onSwitchWorkspace}
            onOpenInSplit={slot === "primary" ? props.onOpenInSplit : undefined}
            onConfigure={props.onConfigure}
            onAddWorkspace={props.onAddWorkspace}
          />
        </div>

        <div className="views" role="tablist" aria-label={`${displayName(ws)} views`}>
          <button role="tab" aria-selected={view === "overview"} onClick={() => props.onChangeView("overview")}>
            Overview
          </button>
          {canJobs && (
            <button role="tab" aria-selected={view === "jobs"} onClick={() => props.onChangeView("jobs")}>
              Jobs &amp; Pipelines
            </button>
          )}
          {canData && (
            <button role="tab" aria-selected={view === "data"} onClick={() => props.onChangeView("data")}>
              Data Explorer
            </button>
          )}
          {canSQL && (
            <button role="tab" aria-selected={view === "sql"} onClick={() => props.onChangeView("sql")}>
              SQL
            </button>
          )}
          {canNotebooks && (
            <button role="tab" aria-selected={view === "notebooks"} onClick={() => props.onChangeView("notebooks")}>
              Notebooks
            </button>
          )}
          {canVolumes && (
            <button role="tab" aria-selected={view === "volumes"} onClick={() => props.onChangeView("volumes")}>
              Volumes
            </button>
          )}
          {canSecrets && (
            <button role="tab" aria-selected={view === "secrets"} onClick={() => props.onChangeView("secrets")}>
              Secrets
            </button>
          )}
          {canInsights && (
            <button role="tab" aria-selected={view === "insights"} onClick={() => props.onChangeView("insights")}>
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
              onClick={props.onOpenSearch}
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
                onBack={props.onBack ?? (() => props.onChangeView(returnView))}
                onOpenNotebook={
                  canNotebooks
                    ? (path) => {
                        setSource({ id: crypto.randomUUID(), path });
                        props.onChangeView("notebooks");
                      }
                    : undefined
                }
              />
            </div>
          )}
          {openedViews.data && canData && verified && (
            <div key={"data" + identity} className="content" hidden={view !== "data"}>
              <DataExplorer
                onOpenRun={openRun}
                importPath={upload?.path}
                importId={upload?.id}
                workspace={ws}
                visible={visible && view === "data"}
                search={search?.term}
                searchId={search?.id}
                target={props.target && sameIdentity(props.target, caps) ? props.target : undefined}
                onOpenInSQL={props.onOpenInSQL}
              />
            </div>
          )}
          {openedViews.sql && canSQL && (
            <div key={`sql:${principal}`} className="content flush" hidden={view !== "sql"}>
              <SqlView
                workbookRequest={workbook}
                workspace={ws}
                visible={visible && view === "sql"}
                authEpoch={authEpoch}
                includeVolumes={canVolumes}
                openRequest={
                  props.completion?.kind === "sql" && props.completion.profile === profile ? props.completion : null
                }
                onSearchAll={
                  canData
                    ? (term) => {
                        setSearch({ id: crypto.randomUUID(), term });
                        props.onChangeView("data");
                      }
                    : undefined
                }
                draftQuery={props.sqlDraft?.profile === profile ? props.sqlDraft : null}
                onOpenVolume={canVolumes ? props.onOpenVolume : undefined}
                onGraduateFile={props.onGraduateFile}
              />
            </div>
          )}

          {openedViews.notebooks && canNotebooks && (
            <div key={`nb:${principal}`} className="content flush" hidden={view !== "notebooks"}>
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
                onOpenVolume={canVolumes ? props.onOpenVolume : undefined}
                onGraduateFile={props.onGraduateFile}
              />
            </div>
          )}

          {openedViews.volumes && canVolumes && (
            <div key={`vol:${principal}`} className="content flush" hidden={view !== "volumes"}>
              <VolumesView
                onImport={
                  canData
                    ? (path) => {
                        setUpload({ id: crypto.randomUUID(), path });
                        props.onChangeView("data");
                      }
                    : undefined
                }
                workspace={ws}
                visible={visible && view === "volumes"}
                authEpoch={authEpoch}
                openPath={props.volumeTarget?.profile === profile ? props.volumeTarget : null}
                onOpenInSQL={(sql) => props.onOpenInSQL(sql)}
              />
            </div>
          )}

          {openedViews.secrets && canSecrets && (
            <div key={`sec:${principal}`} className="content flush" hidden={view !== "secrets"}>
              <SecretsView workspace={ws} visible={visible && view === "secrets"} authEpoch={authEpoch} />
            </div>
          )}

          {view === "insights" && canInsights && (
            <div key={`ins:${principal}`} className="content flush">
              <InsightsView
                workspace={ws}
                capabilities={capabilities}
                visible={visible}
                onOpenInSQL={(sql) => props.onOpenInSQL(sql)}
              />
            </div>
          )}

          <div className="content" hidden={flushActive}>
            <Overview
              actions={{
                ...props.actions,
                workbook: (path) => {
                  setWorkbook({ id: crypto.randomUUID(), path });
                  props.onChangeView("sql");
                },
              }}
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
}
