import { useEffect, useState } from "react";
import type { Completion, Workspace } from "../../bindings/dbx-desktop";
import { useCapabilities } from "../access/useCapabilities";
import { InsightsView } from "../insights/InsightsView";
import { displayName, shortHost } from "../lib";
import { NotebookView } from "../notebook/NotebookView";
import { Overview } from "../Overview";
import { SqlView } from "../sql/SqlView";
import { VolumesView } from "../volumes/VolumesView";
import { connectWorkspace, useWorkspaceConnection } from "./connectionStore";
import {
  effectiveSecurity,
  formatAttributeLabel,
  inlineBadges,
  isViewVisible,
  securityBadgeLabel,
  type WorkspaceView,
} from "./model";

export interface WorkspacePaneProps {
  workspace: Workspace;
  slot: "primary" | "split" | "hidden";
  isSplitActive: boolean;
  view: WorkspaceView;
  authEpoch: number;
  completion: Completion | null;
  sqlDraft: { id: string; profile: string; sql: string } | null;
  volumeTarget: { id: string; profile: string; path: string } | null;
  onChangeView: (view: WorkspaceView) => void;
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
  const secBadge = securityBadgeLabel(sec, ws.meta.prod);
  const attrBadges = inlineBadges(ws, null, "none");

  const canSQL = isViewVisible(ws, "sql", has);
  const canNotebooks = isViewVisible(ws, "notebooks", has);
  const canVolumes = isViewVisible(ws, "volumes", has);
  const canInsights = isViewVisible(ws, "insights", has);

  // Track which heavy views have been opened for this workspace so results and
  // sessions survive switching tabs within the workspace.
  const [openedViews, setOpenedViews] = useState<Record<WorkspaceView, boolean>>(() => ({
    overview: true,
    sql: view === "sql",
    notebooks: view === "notebooks",
    volumes: view === "volumes",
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
      (view === "insights" && !canInsights)
    ) {
      props.onChangeView("overview");
    }
  }, [view, canSQL, canNotebooks, canVolumes, canInsights, props.onChangeView]);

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
      <header className={`identity${sec.highlightBanner ? " banner-highlight" : ""}`}>
        <span className="dot" aria-hidden="true" />
        <div className="who">
          <strong>{displayName(ws)}</strong>
          <span className="muted mono">{shortHost(ws.profile.host)}</span>
          {ws.meta.group && <span className="ws-attr-chip">{ws.meta.group}</span>}
          {attrBadges.map((b) => (
            <span key={`${b.key}:${b.value}`} className="ws-attr-chip" title={`${formatAttributeLabel(b.key)}: ${b.value}`}>
              {b.value}
            </span>
          ))}
        </div>

        {secBadge && (
          <span className={`badge ${sec.readOnly ? "ro" : sec.level === "elevated" ? "warn" : "prod"}`}>
            {sec.readOnly ? "Read-only" : secBadge === "Prod" ? "Production" : secBadge}
          </span>
        )}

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
          {canInsights && (
            <button role="tab" aria-selected={view === "insights"} onClick={() => props.onChangeView("insights")}>
              Insights
            </button>
          )}
        </div>

        <div className="row" style={{ flexWrap: "nowrap", gap: 4 }}>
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
              title={`Search local scratchpads (${isMac ? "Cmd+K" : "Ctrl+K"})`}
              onClick={props.onOpenSearch}
            >
              Search <span className="keys">{isMac ? "⌘K" : "Ctrl+K"}</span>
            </button>
          )}
          <button
            type="button"
            className="btn small"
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
                className="btn small"
                title="Swap left and right workspaces"
                aria-label="Swap panes"
                onClick={props.onSwapPanes}
              >
                ⇄
              </button>
              <button
                type="button"
                className="btn small"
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
