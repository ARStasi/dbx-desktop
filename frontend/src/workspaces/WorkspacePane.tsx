import { useEffect, useState } from "react";
import type { Completion, Workspace } from "../../bindings/dbx-desktop";
import { useCapabilities } from "../access/useCapabilities";
import { InsightsView } from "../insights/InsightsView";
import { displayName } from "../lib";
import { NotebookView } from "../notebook/NotebookView";
import { Overview } from "../Overview";
import { SecretsView } from "../secrets/SecretsView";
import { SqlView } from "../sql/SqlView";
import { VolumesView } from "../volumes/VolumesView";
import { connectWorkspace, useWorkspaceConnection } from "./connectionStore";
import { effectiveSecurity, isViewVisible, type WorkspaceView } from "./model";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

export interface WorkspacePaneProps {
  workspace: Workspace;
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
  const capabilities = useCapabilities(profile, authEpoch);
  const { has } = capabilities;

  const sec = effectiveSecurity(ws.meta);

  const canSQL = isViewVisible(ws, "sql", has);
  const canNotebooks = isViewVisible(ws, "notebooks", has);
  const canVolumes = isViewVisible(ws, "volumes", has);
  const canSecrets = isViewVisible(ws, "secrets", has);
  const canInsights = isViewVisible(ws, "insights", has);

  // Track which heavy views have been opened for this workspace so results and
  // sessions survive switching tabs within the workspace.
  const [openedViews, setOpenedViews] = useState<Record<WorkspaceView, boolean>>(() => ({
    overview: true,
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
      (view === "sql" && !canSQL) ||
      (view === "notebooks" && !canNotebooks) ||
      (view === "volumes" && !canVolumes) ||
      (view === "secrets" && !canSecrets) ||
      (view === "insights" && !canInsights)
    ) {
      props.onChangeView("overview");
    }
  }, [view, canSQL, canNotebooks, canVolumes, canSecrets, canInsights, props.onChangeView]);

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

      {openedViews.sql && canSQL && (
        <div key={`sql:${profile}:${authEpoch}`} className="content flush" hidden={view !== "sql"}>
          <SqlView
            workspace={ws}
            visible={visible && view === "sql"}
            authEpoch={authEpoch}
            includeVolumes={canVolumes}
            openRequest={props.completion?.kind === "sql" && props.completion.profile === profile ? props.completion : null}
            draftQuery={props.sqlDraft?.profile === profile ? props.sqlDraft : null}
            onOpenVolume={canVolumes ? props.onOpenVolume : undefined}
            onGraduateFile={props.onGraduateFile}
          />
        </div>
      )}

      {openedViews.notebooks && canNotebooks && (
        <div key={`nb:${profile}:${authEpoch}`} className="content flush" hidden={view !== "notebooks"}>
          <NotebookView
            workspace={ws}
            visible={visible && view === "notebooks"}
            authEpoch={authEpoch}
            includeVolumes={canVolumes}
            includeSecrets={canSecrets}
            openRequest={props.completion?.kind === "notebooks" && props.completion.profile === profile ? props.completion : null}
            onOpenVolume={canVolumes ? props.onOpenVolume : undefined}
            onGraduateFile={props.onGraduateFile}
          />
        </div>
      )}

      {openedViews.volumes && canVolumes && (
        <div key={`vol:${profile}:${authEpoch}`} className="content flush" hidden={view !== "volumes"}>
          <VolumesView
            workspace={ws}
            visible={visible && view === "volumes"}
            authEpoch={authEpoch}
            openPath={props.volumeTarget?.profile === profile ? props.volumeTarget : null}
            onOpenInSQL={(sql) => props.onOpenInSQL(sql)}
          />
        </div>
      )}

      {openedViews.secrets && canSecrets && (
        <div key={`sec:${profile}:${authEpoch}`} className="content flush" hidden={view !== "secrets"}>
          <SecretsView workspace={ws} visible={visible && view === "secrets"} authEpoch={authEpoch} />
        </div>
      )}

      {view === "insights" && canInsights && (
        <div key={`ins:${profile}:${authEpoch}`} className="content flush">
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
          key={`${profile}:${authEpoch}`}
          workspace={ws}
          authEpoch={authEpoch}
          capabilities={capabilities}
          onSignIn={props.onSignIn}
          onConfigure={props.onConfigure}
        />
      </div>
    </section>
  );
}
