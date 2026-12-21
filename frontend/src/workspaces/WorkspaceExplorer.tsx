import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent as ReactMouseEvent } from "react";
import { WorkspaceService, type AppStatus, type Workspace } from "../../bindings/dbx-desktop";
import type { ExplorerPrefs } from "../../bindings/dbx-desktop/internal/settings/models";
import { enabled } from "../shared/features";
import { capabilityHas, useAllCapabilities } from "../access/useCapabilities";
import { displayName, shortHost } from "../lib";
import {
  ensureCatalogs,
  ensureSchemas,
  ensureTables,
  ensureVolumes,
  pathKey,
  useCatalogStore,
} from "../sql/catalogStore";
import { qualified } from "../sql/csv";
import { CloudStatusIndicator } from "../status/CloudStatusIndicator";
import { connectMany, connectWorkspace, disconnectWorkspace, useConnections } from "./connectionStore";
import {
  buildGroupTree,
  collectAllGroupIds,
  collectAttributeKeys,
  collectGroups,
  collectNodeWorkspaces,
  collectTags,
  effectiveSecurity,
  filterCatalogsByVisibility,
  filterWorkspaces,
  formatAttributeLabel,
  formatGroupByLabel,
  groupLeafName,
  inlineBadges,
  isViewVisible,
  normalizeGroupPath,
  parentGroupPath,
  securityBadgeLabel,
  shouldShowExplorerSearch,
  DEFAULT_SIDEBAR_WIDTH,
  type WorkspaceConnection,
  type WorkspaceDropPatch,
  type WorkspaceGroupNode,
  type WorkspaceView,
} from "./model";

export interface WorkspaceExplorerProps {
  workspaces: Workspace[];
  prefs: ExplorerPrefs;
  palette: string[];
  primaryProfile: string;
  splitProfile: string;
  activeAppView: string; // "workspace" | "projects" | "profiles" | "status" | "settings"
  workspaceViews: Record<string, WorkspaceView>;
  authEpoch: Record<string, number>;
  cli: AppStatus["cli"] | undefined;
  onUpdatePrefs: (patch: Partial<ExplorerPrefs>) => void;
  onPreviewSidebarWidth?: (width: number) => void;
  onCollapseSidebar: () => void;
  onOpenWorkspace: (ws: Workspace, view?: WorkspaceView, opts?: { inSplit?: boolean }) => void;
  onOpenTableInSQL: (ws: Workspace, sql: string, inSplit?: boolean) => void;
  onOpenVolumePath: (ws: Workspace, volumePath: string, inSplit?: boolean) => void;
  onToggleExpand: (ws: Workspace) => void;
  onConfigure: (ws: Workspace) => void;
  onSignIn: (ws: Workspace) => void;
  onAddWorkspace: (initialGroup?: string) => void;
  onOpenAppView: (view: "operations" | "projects" | "profiles" | "status" | "settings") => void;
  onWorkspaceMutated: () => void;
}

type ContextMenuState =
  | {
      kind: "group";
      x: number;
      y: number;
      node: WorkspaceGroupNode;
      siblingPaths: string[];
      siblingIndex: number;
    }
  | {
      kind: "workspace";
      x: number;
      y: number;
      ws: Workspace;
    }
  | null;

type DragPayload =
  | { kind: "workspace"; profile: string }
  | { kind: "group"; fullPath: string; parentPath: string }
  | null;

function clampMenuPos(x: number, y: number, menuW = 228, menuH = 320): { left: number; top: number } {
  const pad = 8;
  const maxX = Math.max(pad, window.innerWidth - menuW - pad);
  const maxY = Math.max(pad, window.innerHeight - menuH - pad);
  return {
    left: Math.min(Math.max(pad, x), maxX),
    top: Math.min(Math.max(pad, y), maxY),
  };
}

/** Compact live catalog subtree rendered inside an expanded workspace node in the explorer. */
function ExplorerCatalogTree(props: {
  workspace: Workspace;
  authEpoch: number;
  includeVolumes: boolean;
  onOpenTable: (sql: string, inSplit: boolean) => void;
  onOpenVolume: (path: string, inSplit: boolean) => void;
}) {
  const { workspace, authEpoch, includeVolumes } = props;
  const profile = workspace.profile.name;
  const snap = useCatalogStore(profile, authEpoch);
  const [openCatalogs, setOpenCatalogs] = useState<Record<string, boolean>>({});
  const [openSchemas, setOpenSchemas] = useState<Record<string, boolean>>({});

  useEffect(() => {
    ensureCatalogs(profile, authEpoch);
  }, [profile, authEpoch]);

  const visibleCatalogs = useMemo(
    () => filterCatalogsByVisibility(snap.all.items, snap.prefs.visible, workspace.meta.visibility),
    [snap.all.items, snap.prefs.visible, workspace.meta.visibility],
  );

  if (snap.all.state === "loading" && visibleCatalogs.length === 0) {
    return <div className="exp-tree-note">Loading catalogs…</div>;
  }
  if (snap.all.state === "error") {
    return <div className="exp-tree-note err" title={snap.all.error}>Catalogs unavailable</div>;
  }
  if (visibleCatalogs.length === 0) {
    return <div className="exp-tree-note">No visible catalogs</div>;
  }

  return (
    <div className="exp-cat-list">
      {visibleCatalogs.map((cat) => {
        const catOpen = !!openCatalogs[cat];
        const schLoad = snap.schemas[cat];
        return (
          <div key={cat} className="exp-cat-node">
            <button
              type="button"
              className="exp-sub-btn exp-cat-btn"
              onClick={() => {
                const next = !catOpen;
                setOpenCatalogs((m) => ({ ...m, [cat]: next }));
                if (next) ensureSchemas(profile, authEpoch, cat);
              }}
            >
              <span className="exp-chev" aria-hidden="true">{catOpen ? "▾" : "▸"}</span>
              <span className="exp-cat-icon" aria-hidden="true">◫</span>
              <span className="exp-sub-label mono">{cat}</span>
            </button>
            {catOpen && (
              <div className="exp-cat-children">
                {schLoad?.state === "loading" && <div className="exp-tree-note">Loading…</div>}
                {schLoad?.state === "error" && <div className="exp-tree-note err">Failed</div>}
                {schLoad?.state === "ready" && schLoad.items.length === 0 && (
                  <div className="exp-tree-note">Empty</div>
                )}
                {(schLoad?.items ?? []).map((sch) => {
                  const sk = pathKey(cat, sch);
                  const schOpen = !!openSchemas[sk];
                  const tblLoad = snap.tables[sk];
                  const volLoad = snap.volumes[sk];
                  return (
                    <div key={sk} className="exp-schema-node">
                      <button
                        type="button"
                        className="exp-sub-btn exp-schema-btn"
                        onClick={() => {
                          const next = !schOpen;
                          setOpenSchemas((m) => ({ ...m, [sk]: next }));
                          if (next) {
                            ensureTables(profile, authEpoch, cat, sch);
                            if (includeVolumes) ensureVolumes(profile, authEpoch, cat, sch);
                          }
                        }}
                      >
                        <span className="exp-chev" aria-hidden="true">{schOpen ? "▾" : "▸"}</span>
                        <span className="exp-sub-label mono">{sch}</span>
                      </button>
                      {schOpen && (
                        <div className="exp-leaf-list">
                          {tblLoad?.state === "loading" && <div className="exp-tree-note">Loading…</div>}
                          {(tblLoad?.items ?? []).map((t) => (
                            <button
                              key={`t:${t.name}`}
                              type="button"
                              className="exp-sub-btn exp-leaf-btn"
                              title={`Query ${t.fullName} (Shift+click for split pane)`}
                              onClick={(e) =>
                                props.onOpenTable(
                                  `SELECT *\nFROM ${qualified(cat, sch, t.name)}\nLIMIT 100;`,
                                  e.shiftKey,
                                )
                              }
                            >
                              <span className="exp-leaf-kind" aria-hidden="true">
                                {t.type.toUpperCase().includes("VIEW") ? "V" : "T"}
                              </span>
                              <span className="exp-sub-label mono">{t.name}</span>
                            </button>
                          ))}
                          {includeVolumes &&
                            (volLoad?.items ?? []).map((v) => (
                              <button
                                key={`v:${v.name}`}
                                type="button"
                                className="exp-sub-btn exp-leaf-btn"
                                title={`Browse ${v.rootPath} (Shift+click for split pane)`}
                                onClick={(e) => props.onOpenVolume(v.rootPath, e.shiftKey)}
                              >
                                <span className="exp-leaf-kind vol" aria-hidden="true">F</span>
                                <span className="exp-sub-label mono">{v.name}</span>
                              </button>
                            ))}
                          {tblLoad?.state === "ready" &&
                            tblLoad.items.length === 0 &&
                            (!includeVolumes || (volLoad?.state === "ready" && volLoad.items.length === 0)) && (
                              <div className="exp-tree-note">No objects</div>
                            )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export const WorkspaceExplorer = memo(function WorkspaceExplorer(props: WorkspaceExplorerProps) {
  const connections = useConnections();
  const allCaps = useAllCapabilities();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "connected" | "pinned">("all");
  const [selectedTag, setSelectedTag] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);

  // Inline group creation bar state (supports top-level groups, subgroups, and optional auto-assign)
  const [createGroupState, setCreateGroupState] = useState<{
    parentPath: string;
    assignProfile?: string;
  } | null>(null);
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupColor, setNewGroupColor] = useState("");

  // Inline group rename state
  const [renamingGroupPath, setRenamingGroupPath] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  // Floating context menu for group headers and workspace rows
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null);

  const [catalogOpenByWs, setCatalogOpenByWs] = useState<Record<string, boolean>>({});
  const [dragPayload, setDragPayload] = useState<DragPayload>(null);
  const [dragOverGroupId, setDragOverGroupId] = useState<string | null>(null);
  const [dragOverWsProfile, setDragOverWsProfile] = useState<string | null>(null);
  const [resizing, setResizing] = useState(false);

  const popRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!customizeOpen) return;
    const onDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        setCustomizeOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [customizeOpen]);

  useEffect(() => {
    if (!contextMenu) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    const onScroll = () => setContextMenu(null);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (createGroupState) {
      createInputRef.current?.focus();
    }
  }, [createGroupState]);

  useEffect(() => {
    if (renamingGroupPath) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingGroupPath]);

  const selectable = useMemo(
    () => props.workspaces.filter((w) => !w.profile.isAccount),
    [props.workspaces],
  );
  const visibleCount = useMemo(
    () => selectable.filter((w) => props.prefs.showHidden || !w.meta.hidden).length,
    [selectable, props.prefs.showHidden],
  );
  const connectedCount = useMemo(
    () => selectable.filter((w) => connections[w.profile.name]?.status === "connected").length,
    [selectable, connections],
  );
  const attrKeys = useMemo(() => collectAttributeKeys(selectable), [selectable]);
  const allTags = useMemo(() => collectTags(selectable), [selectable]);
  const existingGroups = useMemo(
    () => collectGroups(selectable, props.prefs.customGroups),
    [selectable, props.prefs.customGroups],
  );

  const hasActiveFilter = !!(query.trim() || selectedTag || statusFilter !== "all");

  const filtered = useMemo(
    () =>
      filterWorkspaces(
        selectable,
        {
          query,
          tag: selectedTag,
          statusFilter,
          showHidden: !!props.prefs.showHidden,
        },
        connections,
      ),
    [selectable, query, selectedTag, statusFilter, props.prefs.showHidden, connections],
  );

  const groupBy = props.prefs.groupBy || "group";
  const subGroupBy = props.prefs.subGroupBy && props.prefs.subGroupBy !== "none" && props.prefs.subGroupBy !== groupBy
    ? props.prefs.subGroupBy
    : "";
  const sortBy = props.prefs.sortBy || "name";

  const groupTree = useMemo(
    () =>
      buildGroupTree(filtered, {
        groupBy,
        subGroupBy,
        sortBy,
        connections,
        customGroups: props.prefs.customGroups,
        groupColors: props.prefs.groupColors,
        hideEmpty: hasActiveFilter,
      }),
    [filtered, groupBy, subGroupBy, sortBy, connections, props.prefs.customGroups, props.prefs.groupColors, hasActiveFilter],
  );

  const allGroupIds = useMemo(() => collectAllGroupIds(groupTree), [groupTree]);
  const collapsedSet = useMemo(() => new Set(props.prefs.collapsedGroups ?? []), [props.prefs.collapsedGroups]);
  const allCollapsed = allGroupIds.length > 0 && allGroupIds.every((id) => collapsedSet.has(id));

  const toggleGroupCollapse = (id: string) => {
    const next = new Set(collapsedSet);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    props.onUpdatePrefs({ collapsedGroups: [...next] });
  };

  const toggleCollapseAll = () => {
    if (allGroupIds.length === 0) return;
    if (allCollapsed) {
      const remaining = (props.prefs.collapsedGroups ?? []).filter((id) => !allGroupIds.includes(id));
      props.onUpdatePrefs({ collapsedGroups: remaining });
    } else {
      const next = new Set([...(props.prefs.collapsedGroups ?? []), ...allGroupIds]);
      props.onUpdatePrefs({ collapsedGroups: [...next] });
    }
  };

  const openCreateGroup = (parentPath = "", assignProfile?: string) => {
    setContextMenu(null);
    setRenamingGroupPath(null);
    setCreateGroupState({ parentPath, assignProfile });
    setNewGroupName("");
    setNewGroupColor("");
  };

  const submitCreateGroup = async () => {
    if (!createGroupState) return;
    const raw = normalizeGroupPath(newGroupName);
    if (!raw) return;
    const fullPath = createGroupState.parentPath
      ? normalizeGroupPath(`${createGroupState.parentPath}/${raw}`)
      : raw;
    if (!fullPath) return;

    await WorkspaceService.CreateGroup(fullPath, newGroupColor);
    if (createGroupState.assignProfile) {
      await WorkspaceService.AssignGroup([createGroupState.assignProfile], fullPath);
    }
    // Ensure parent group is expanded if creating a subgroup
    if (createGroupState.parentPath) {
      const parentId = `group:${createGroupState.parentPath.toLowerCase()}`;
      if (collapsedSet.has(parentId)) {
        const next = new Set(collapsedSet);
        next.delete(parentId);
        props.onUpdatePrefs({ collapsedGroups: [...next] });
      }
    }
    setCreateGroupState(null);
    setNewGroupName("");
    setNewGroupColor("");
    props.onWorkspaceMutated();
  };

  const startRenameGroup = (fullPath: string) => {
    setContextMenu(null);
    setCreateGroupState(null);
    setRenamingGroupPath(fullPath);
    setRenameDraft(groupLeafName(fullPath));
  };

  const commitRenameGroup = async () => {
    if (!renamingGroupPath) return;
    const oldPath = renamingGroupPath;
    const trimmed = normalizeGroupPath(renameDraft);
    setRenamingGroupPath(null);
    setRenameDraft("");
    if (!trimmed) return;
    const parent = parentGroupPath(oldPath);
    const nextPath = renameDraft.includes("/")
      ? trimmed
      : parent
        ? `${parent}/${trimmed}`
        : trimmed;
    if (!nextPath || nextPath === oldPath) return;
    await WorkspaceService.RenameGroup(oldPath, nextPath);
    props.onWorkspaceMutated();
  };

  const handleDeleteGroup = async (fullPath: string) => {
    setContextMenu(null);
    await WorkspaceService.DeleteGroup(fullPath);
    props.onWorkspaceMutated();
  };

  const handleSetGroupColor = async (fullPath: string, color: string) => {
    setContextMenu(null);
    await WorkspaceService.SetGroupColor(fullPath, color);
    props.onWorkspaceMutated();
  };

  const handleReorderSiblingGroup = async (siblingPaths: string[], fromIdx: number, toIdx: number) => {
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx || fromIdx >= siblingPaths.length || toIdx >= siblingPaths.length) {
      return;
    }
    const nextSiblings = [...siblingPaths];
    const [moved] = nextSiblings.splice(fromIdx, 1);
    nextSiblings.splice(toIdx, 0, moved);

    // Rebuild the full customGroups order preserving all non-sibling entries while placing reordered siblings in order.
    const existing = props.prefs.customGroups ?? [];
    const sibSet = new Set(nextSiblings.map((p) => p.toLowerCase()));
    const result: string[] = [];
    let inserted = false;
    for (const g of existing) {
      const norm = normalizeGroupPath(g);
      if (!norm) continue;
      if (sibSet.has(norm.toLowerCase())) {
        if (!inserted) {
          result.push(...nextSiblings);
          inserted = true;
        }
      } else {
        result.push(norm);
      }
    }
    if (!inserted) {
      result.push(...nextSiblings);
    }
    await WorkspaceService.ReorderGroups(result);
    props.onWorkspaceMutated();
  };

  const applyDropPatch = async (profile: string, patch: WorkspaceDropPatch) => {
    const ws = selectable.find((w) => w.profile.name === profile);
    if (!ws) return;
    if (patch.group !== undefined && !patch.attrs) {
      await WorkspaceService.AssignGroup([profile], patch.group);
      props.onWorkspaceMutated();
      return;
    }
    const nextAttrs = { ...(ws.meta.attributes ?? {}) };
    if (patch.attrs) {
      for (const [k, v] of Object.entries(patch.attrs)) {
        if (v) nextAttrs[k] = v;
        else delete nextAttrs[k];
      }
    }
    const nextGroup = patch.group !== undefined ? patch.group : ws.meta.group;
    await WorkspaceService.UpdateMeta(profile, {
      ...ws.meta,
      group: nextGroup,
      attributes: Object.keys(nextAttrs).length > 0 ? nextAttrs : null,
    });
    if (patch.group) {
      await WorkspaceService.CreateGroup(patch.group, "").catch(() => {});
    }
    props.onWorkspaceMutated();
  };

  const handleDropOnGroup = async (node: WorkspaceGroupNode, siblingPaths: string[]) => {
    setDragOverGroupId(null);
    setDragOverWsProfile(null);
    const payload = dragPayload;
    setDragPayload(null);
    if (!payload) return;

    if (payload.kind === "workspace") {
      if (node.dropPatch) {
        await applyDropPatch(payload.profile, node.dropPatch);
      }
    } else if (payload.kind === "group" && node.isCustom && node.fullPath) {
      if (payload.fullPath.toLowerCase() === node.fullPath.toLowerCase()) return;
      const targetParent = parentGroupPath(node.fullPath);
      if (payload.parentPath.toLowerCase() === targetParent.toLowerCase()) {
        const fromIdx = siblingPaths.findIndex((p) => p.toLowerCase() === payload.fullPath.toLowerCase());
        const toIdx = siblingPaths.findIndex((p) => p.toLowerCase() === node.fullPath!.toLowerCase());
        if (fromIdx >= 0 && toIdx >= 0) {
          await handleReorderSiblingGroup(siblingPaths, fromIdx, toIdx);
        }
      }
    }
  };

  const handleDropOnWorkspace = async (targetWs: Workspace, groupNode: WorkspaceGroupNode) => {
    setDragOverWsProfile(null);
    setDragOverGroupId(null);
    const payload = dragPayload;
    setDragPayload(null);
    if (!payload || payload.kind !== "workspace" || payload.profile === targetWs.profile.name) return;

    const sameBucket = groupNode.workspaces.some((w) => w.profile.name === payload.profile);
    if (sameBucket && sortBy === "manual") {
      const order = groupNode.workspaces.map((w) => w.profile.name);
      const fromIdx = order.indexOf(payload.profile);
      const toIdx = order.indexOf(targetWs.profile.name);
      if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
        order.splice(fromIdx, 1);
        order.splice(toIdx, 0, payload.profile);
        // Merge with full workspace order so other groups keep their relative ordering
        const inBucket = new Set(order);
        const fullOrder: string[] = [];
        let inserted = false;
        for (const w of selectable) {
          if (inBucket.has(w.profile.name)) {
            if (!inserted) {
              fullOrder.push(...order);
              inserted = true;
            }
          } else {
            fullOrder.push(w.profile.name);
          }
        }
        if (!inserted) fullOrder.push(...order);
        await WorkspaceService.ReorderWorkspaces(fullOrder);
        props.onWorkspaceMutated();
      }
      return;
    }

    if (groupNode.dropPatch) {
      await applyDropPatch(payload.profile, groupNode.dropPatch);
    }
  };

  const handleConnectAll = () => {
    const targets = selectable
      .filter((w) => !w.meta.hidden && !w.meta.manualConnect)
      .map((w) => w.profile.name);
    connectMany(targets, true).catch(() => {});
  };

  const handleConnectGroup = (node: WorkspaceGroupNode) => {
    setContextMenu(null);
    const members = collectNodeWorkspaces(node);
    const targets = members
      .filter((w) => !w.meta.hidden && !w.meta.manualConnect)
      .map((w) => w.profile.name);
    if (targets.length > 0) {
      connectMany(targets, true).catch(() => {});

    }
  };

  const handleDisconnectGroup = (node: WorkspaceGroupNode) => {
    setContextMenu(null);
    for (const w of collectNodeWorkspaces(node)) {
      if (connections[w.profile.name]?.status === "connected") {
        disconnectWorkspace(w.profile.name);
      }
    }
  };

  const handleTogglePin = async (ws: Workspace) => {
    setContextMenu(null);
    await WorkspaceService.UpdateMeta(ws.profile.name, {
      ...ws.meta,
      pinned: !ws.meta.pinned,
    });
    props.onWorkspaceMutated();
  };

  const handleMoveWorkspaceToGroup = async (ws: Workspace, targetGroup: string) => {
    setContextMenu(null);
    await WorkspaceService.AssignGroup([ws.profile.name], targetGroup);
    props.onWorkspaceMutated();
  };

  const toggleBadgeAttr = (key: string) => {
    const cur = props.prefs.badgeAttributes ?? [];
    const next = cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key];
    props.onUpdatePrefs({ badgeAttributes: next });
  };

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = navRef.current?.getBoundingClientRect().width || props.prefs.sidebarWidth || DEFAULT_SIDEBAR_WIDTH;
    let latestW = Math.round(startW);
    let rafId = 0;
    setResizing(true);

    const onMove = (ev: MouseEvent) => {
      latestW = Math.min(480, Math.max(200, Math.round(startW + (ev.clientX - startX))));
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          props.onPreviewSidebarWidth?.(latestW);
        });
      }
    };
    const onUp = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      setResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      props.onPreviewSidebarWidth?.(latestW);
      props.onUpdatePrefs({ sidebarWidth: latestW });
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const resetSidebarWidth = () => {
    props.onPreviewSidebarWidth?.(DEFAULT_SIDEBAR_WIDTH);
    props.onUpdatePrefs({ sidebarWidth: DEFAULT_SIDEBAR_WIDTH });
  };

  const statusTitle = (conn: WorkspaceConnection | undefined, ws: Workspace): string => {
    const st = conn?.status ?? "disconnected";
    if (st === "connected") return `Connected${conn?.user ? ` as ${conn.user}` : ""}`;
    if (st === "connecting") return "Connecting…";
    if (st === "expired") return `Sign-in expired: ${conn?.error || "reauthenticate"}`;
    if (st === "error") return `Connection error: ${conn?.error || ""}`;
    return ws.meta.manualConnect ? "Disconnected (manual connect)" : "Disconnected";
  };

  const canDragWorkspaces =
    groupBy === "group" || groupBy.startsWith("attr:") || subGroupBy.startsWith("attr:") || sortBy === "manual";

  const openGroupContextMenu = (
    e: ReactMouseEvent,
    node: WorkspaceGroupNode,
    siblingPaths: string[],
    siblingIndex: number,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = e.type === "contextmenu" ? e.clientX : rect.right - 180;
    const y = e.type === "contextmenu" ? e.clientY : rect.bottom + 4;
    setContextMenu({ kind: "group", x, y, node, siblingPaths, siblingIndex });
  };

  const openWorkspaceContextMenu = (e: ReactMouseEvent, ws: Workspace) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = e.type === "contextmenu" ? e.clientX : rect.right - 190;
    const y = e.type === "contextmenu" ? e.clientY : rect.bottom + 4;
    setContextMenu({ kind: "workspace", x, y, ws });
  };

  const renderWorkspaceRow = (ws: Workspace, groupNode: WorkspaceGroupNode) => {
    const profile = ws.profile.name;
    const conn = connections[profile];
    const status = conn?.status ?? "disconnected";
    const sec = effectiveSecurity(ws.meta);
    const secBadge = securityBadgeLabel(sec, ws.meta.prod);
    const badges = inlineBadges(ws, props.prefs.badgeAttributes, groupBy, subGroupBy);
    const expanded = !!ws.meta.navigation?.expanded;
    const isPrimary = props.activeAppView === "workspace" && props.primaryProfile === profile;
    const isSplit = props.activeAppView === "workspace" && props.splitProfile === profile;
    const currentWsView =
      props.workspaceViews[profile] ?? (ws.meta.navigation?.lastView as WorkspaceView) ?? "overview";
    const caps = allCaps[profile]?.caps;
    const hasCap = (id: string, optIn = false) => capabilityHas(caps, id, optIn);
    const canSQL = isViewVisible(ws, "sql", hasCap);
    const canNotebooks = isViewVisible(ws, "notebooks", hasCap);
    const canVolumes = isViewVisible(ws, "volumes", hasCap);
    const canSecrets = isViewVisible(ws, "secrets", hasCap);
    const canInsights = isViewVisible(ws, "insights", hasCap);
    const catsOpen = !!catalogOpenByWs[profile];
    const isWsDropTarget = dragOverWsProfile === profile && dragPayload?.kind === "workspace";

    return (
      <div
        key={profile}
        className={`exp-ws-node${isPrimary ? " primary" : ""}${isSplit ? " split" : ""}${ws.meta.hidden ? " is-hidden" : ""}${isWsDropTarget ? " ws-drag-over" : ""}`}
        draggable={canDragWorkspaces}
        onDragStart={(e: DragEvent) => {
          e.stopPropagation();
          setDragPayload({ kind: "workspace", profile });
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={
          dragPayload?.kind === "workspace"
            ? (e: DragEvent) => {
                e.preventDefault();
                e.stopPropagation();
                if (dragOverWsProfile !== profile) setDragOverWsProfile(profile);
                if (dragOverGroupId !== groupNode.id) setDragOverGroupId(groupNode.id);
              }
            : undefined
        }
        onDragLeave={() => {
          if (dragOverWsProfile === profile) setDragOverWsProfile(null);
        }}
        onDrop={
          dragPayload?.kind === "workspace"
            ? (e: DragEvent) => {
                e.preventDefault();
                e.stopPropagation();
                handleDropOnWorkspace(ws, groupNode);
              }
            : undefined
        }
        onDragEnd={() => {
          setDragPayload(null);
          setDragOverGroupId(null);
          setDragOverWsProfile(null);
        }}
      >
        <div className="exp-ws-row" onContextMenu={(e) => openWorkspaceContextMenu(e, ws)}>
          {props.prefs.showSubtree && (
            <button
              type="button"
              className="exp-expand-btn"
              aria-label={expanded ? `Collapse ${displayName(ws)}` : `Expand ${displayName(ws)}`}
              aria-expanded={expanded}
              onClick={() => props.onToggleExpand(ws)}
            >
              {expanded ? "▾" : "▸"}
            </button>
          )}

          <button
            type="button"
            className="exp-ws-main"
            aria-current={isPrimary ? "true" : undefined}
            title={`${displayName(ws)} — ${shortHost(ws.profile.host)} (${statusTitle(conn, ws)})`}
            onClick={(e) => props.onOpenWorkspace(ws, undefined, { inSplit: e.shiftKey })}
          >
            <span className="dot" style={{ ["--dot" as string]: ws.meta.color }} aria-hidden="true" />

            <span className="exp-ws-text">
              <span className="exp-ws-line1">
                <span className="name">{displayName(ws)}</span>
                {ws.meta.pinned && (
                  <span className="exp-pin" title="Pinned" aria-label="Pinned">
                    ★
                  </span>
                )}
                {isSplit && <span className="exp-pane-tag">Split</span>}
                {secBadge && (
                  <span className={`badge ${sec.readOnly ? "ro" : sec.level === "elevated" ? "warn" : "prod"}`}>
                    {sec.readOnly ? "RO" : secBadge}
                  </span>
                )}
                {props.prefs.showStatus && status !== "disconnected" && (
                  <span
                    className={`exp-live-dot ${status}`}
                    title={statusTitle(conn, ws)}
                    aria-label={statusTitle(conn, ws)}
                  />
                )}
              </span>

              {props.prefs.showDetails &&
                props.prefs.density !== "compact" &&
                (props.prefs.showHost || badges.length > 0 || props.prefs.showAuth) && (
                  <span className="exp-ws-line2">
                    {props.prefs.showHost && <span className="exp-host mono">{shortHost(ws.profile.host)}</span>}
                    {badges.map((b) => (
                      <span
                        key={`${b.key}:${b.value}`}
                        className="exp-attr-pill"
                        title={`${formatAttributeLabel(b.key)}: ${b.value}`}
                      >
                        {b.value}
                      </span>
                    ))}
                    {props.prefs.showAuth && (
                      <span className="exp-attr-pill">
                        {ws.profile.hasToken
                          ? "PAT"
                          : ws.profile.authType === "databricks-cli"
                            ? "OAuth"
                            : ws.profile.authType}
                      </span>
                    )}
                  </span>
                )}
            </span>
          </button>

          <div className="exp-ws-actions">
            <button
              type="button"
              className="exp-row-btn"
              title="Workspace actions"
              aria-label={`More actions for ${displayName(ws)}`}
              onClick={(e) => openWorkspaceContextMenu(e, ws)}
            >
              ⋯
            </button>
          </div>
        </div>

        {props.prefs.showSubtree && expanded && (
          <div className="exp-subtree">
            {(status === "expired" || status === "error") && (
              <div className="exp-conn-alert">
                <span title={conn?.error}>{status === "expired" ? "Session expired" : "Connection error"}</span>
                {ws.profile.authType === "databricks-cli" && status === "expired" ? (
                  <button type="button" className="exp-inline-link" onClick={() => props.onSignIn(ws)}>
                    Sign in
                  </button>
                ) : (
                  <button
                    type="button"
                    className="exp-inline-link"
                    onClick={() => connectWorkspace(profile, true)}
                  >
                    Retry
                  </button>
                )}
              </div>
            )}

            <div className="exp-view-links">
              {(
                [
                  ["overview", "Overview", true],
                  ["jobs", "Jobs & Pipelines", isViewVisible(ws, "jobs", hasCap)],
                  ["data", "Data Explorer", isViewVisible(ws, "data", hasCap)],
                  ["sql", "SQL", canSQL],
                  ["notebooks", "Notebooks", canNotebooks],
                  ["volumes", "Volumes", canVolumes],
                  ["secrets", "Secrets", canSecrets],
                  ["insights", "Insights", canInsights],
                ] as [WorkspaceView, string, boolean][]
              )
                .filter(([, , shown]) => shown)
                .map(([vid, label]) => (
                  <button
                    key={vid}
                    type="button"
                    className={`exp-sub-btn${(isPrimary || isSplit) && currentWsView === vid ? " active" : ""}`}
                    title={`Open ${displayName(ws)} · ${label} (Shift+click for split pane)`}
                    onClick={(e) => props.onOpenWorkspace(ws, vid, { inSplit: e.shiftKey })}
                  >
                    <span className="exp-sub-label">{label}</span>
                  </button>
                ))}

              {(canSQL || canVolumes) && (
                <div className="exp-catalogs-branch">
                  <button
                    type="button"
                    className="exp-sub-btn"
                    aria-expanded={catsOpen}
                    onClick={() => {
                      const next = !catsOpen;
                      setCatalogOpenByWs((m) => ({ ...m, [profile]: next }));
                      if (next && status !== "connected" && !ws.meta.manualConnect) {
                        connectWorkspace(profile).catch(() => {});
                      }
                    }}
                  >
                    <span className="exp-chev" aria-hidden="true">{catsOpen ? "▾" : "▸"}</span>
                    <span className="exp-sub-label">Catalogs</span>
                  </button>
                  {catsOpen && status !== "connected" && <button className="btn small" disabled={status === "connecting"} onClick={() => connectWorkspace(profile)}>Connect to browse</button>}
                  {catsOpen && status === "connected" && isViewVisible(ws, "data", hasCap) &&
                    <button className="exp-sub-btn" onClick={() => props.onOpenWorkspace(ws, "data")}>Search all visible metadata</button>}
                  {catsOpen && status === "connected" && (
                    <ExplorerCatalogTree
                      workspace={ws}
                      authEpoch={props.authEpoch[profile] ?? 0}
                      includeVolumes={canVolumes}
                      onOpenTable={(sql, inSplit) => props.onOpenTableInSQL(ws, sql, inSplit)}
                      onOpenVolume={(p, inSplit) => props.onOpenVolumePath(ws, p, inSplit)}
                    />
                  )}
                </div>
              )}
            </div>

            {conn?.user && (
              <div className="exp-sub-meta" title={conn.user}>
                {conn.user}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderGroupNode = (node: WorkspaceGroupNode, siblingNodes: WorkspaceGroupNode[]) => {
    const isCollapsed = node.label ? collapsedSet.has(node.id) : false;
    const isRenaming = !!(node.fullPath && renamingGroupPath === node.fullPath);
    const customSiblings = siblingNodes
      .filter((s) => s.isCustom && s.fullPath)
      .map((s) => s.fullPath!);
    const customSibIdx = node.fullPath ? customSiblings.indexOf(node.fullPath) : -1;

    const acceptsWorkspaceDrop = !!node.dropPatch;
    const acceptsGroupDrop =
      !!(
        dragPayload?.kind === "group" &&
        node.isCustom &&
        node.fullPath &&
        dragPayload.fullPath.toLowerCase() !== node.fullPath.toLowerCase() &&
        dragPayload.parentPath.toLowerCase() === parentGroupPath(node.fullPath).toLowerCase()
      );
    const canDropHere =
      (dragPayload?.kind === "workspace" && acceptsWorkspaceDrop) || acceptsGroupDrop;

    return (
      <div
        key={node.id}
        className={`exp-group${node.depth > 0 ? " nested" : ""}${dragOverGroupId === node.id && canDropHere ? " drag-over" : ""}`}
        style={node.color ? ({ ["--grp-color" as string]: node.color } as CSSProperties) : undefined}
        onDragOver={
          canDropHere
            ? (e: DragEvent) => {
                e.preventDefault();
                e.stopPropagation();
                if (dragOverGroupId !== node.id) setDragOverGroupId(node.id);
              }
            : undefined
        }
        onDragLeave={(e: DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node) && dragOverGroupId === node.id) {
            setDragOverGroupId(null);
          }
        }}
        onDrop={
          canDropHere
            ? (e: DragEvent) => {
                e.preventDefault();
                e.stopPropagation();
                handleDropOnGroup(node, customSiblings);
              }
            : undefined
        }
      >
        {node.label && (
          <div
            className={`exp-group-head-row${node.isCustom ? " is-custom" : ""}${node.color ? " has-color" : ""}`}
            draggable={!!(node.isCustom && node.fullPath && !isRenaming)}
            onDragStart={(e: DragEvent) => {
              if (!node.isCustom || !node.fullPath) return;
              e.stopPropagation();
              setDragPayload({
                kind: "group",
                fullPath: node.fullPath,
                parentPath: parentGroupPath(node.fullPath),
              });
              e.dataTransfer.effectAllowed = "move";
            }}
            onDragEnd={() => {
              setDragPayload(null);
              setDragOverGroupId(null);
              setDragOverWsProfile(null);
            }}
            onContextMenu={(e) => openGroupContextMenu(e, node, customSiblings, customSibIdx)}
          >
            {isRenaming ? (
              <div className="exp-group-rename-wrap">
                <input
                  ref={renameInputRef}
                  className="exp-inline-input"
                  aria-label="Rename group"
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitRenameGroup();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setRenamingGroupPath(null);
                      setRenameDraft("");
                    }
                  }}
                  onBlur={() => commitRenameGroup()}
                />
              </div>
            ) : (
              <>
                <button
                  type="button"
                  className="exp-group-head"
                  aria-expanded={!isCollapsed}
                  title={node.fullPath || node.label}
                  onClick={() => toggleGroupCollapse(node.id)}
                  onDoubleClick={(e) => {
                    if (node.isCustom && node.fullPath) {
                      e.stopPropagation();
                      startRenameGroup(node.fullPath);
                    }
                  }}
                >
                  <span className="exp-chev" aria-hidden="true">{isCollapsed ? "▸" : "▾"}</span>
                  {node.color && (
                    <span
                      className="exp-group-swatch"
                      style={{ background: node.color }}
                      aria-hidden="true"
                    />
                  )}
                  <span className="exp-group-name">{node.label}</span>
                  <span
                    className="exp-group-count"
                    title={`${node.connectedCount} of ${node.totalCount} connected`}
                  >
                    {node.totalCount}
                  </span>
                </button>
                <div className="exp-group-actions">
                  {(node.isCustom || node.isUngrouped || node.totalCount > 0) && (
                    <button
                      type="button"
                      className="exp-row-btn"
                      title={`Group options for ${node.label}`}
                      aria-label={`Group options for ${node.label}`}
                      onClick={(e) => openGroupContextMenu(e, node, customSiblings, customSibIdx)}
                    >
                      ⋯
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {!isCollapsed && (
          <div className={`exp-group-items${node.label ? " indented" : ""}`}>
            {node.children.map((ch) => renderGroupNode(ch, node.children))}
            {node.workspaces.map((ws) => renderWorkspaceRow(ws, node))}
            {node.workspaces.length === 0 && node.children.length === 0 && node.isCustom && (
              <div className="exp-tree-note exp-drop-empty">Drop workspaces here or right-click a workspace to move</div>
            )}
          </div>
        )}
      </div>
    );
  };

  // Menu positioning
  const menuPos = contextMenu
    ? clampMenuPos(contextMenu.x, contextMenu.y, 232, contextMenu.kind === "workspace" ? 340 : 310)
    : null;

  const palette = props.palette.length > 0
    ? props.palette
    : ["#FF3621", "#00A972", "#2272B4", "#FFAB00", "#8C5CD9", "#0FA3B1", "#E05C9C", "#7A8B93"];

  const isMac = navigator.userAgent.includes("Mac");
  const showSearch = shouldShowExplorerSearch(selectable.length, hasActiveFilter || filtersOpen);
  const showFilterPills = filtersOpen || statusFilter !== "all" || !!selectedTag;

  return (
    <nav
      ref={navRef}
      className={`rail explorer${props.prefs.density === "compact" ? " compact" : ""}${resizing ? " is-resizing" : ""}`}
      aria-label="Workspace explorer"
    >
      <div className="exp-head">
        <div className="exp-head-title">
          <span className="rail-title">Workspaces</span>
          {visibleCount > 1 && (
            <span className="exp-count-quiet" title={`${connectedCount} of ${visibleCount} connected`}>
              {visibleCount}
            </span>
          )}
        </div>
        <div className="exp-head-actions">
          <button
            type="button"
            className="exp-icon-btn"
            title="Add workspace"
            aria-label="Add workspace"
            onClick={() => props.onAddWorkspace()}
          >
            ＋
          </button>
          <div className="exp-pop-wrap" ref={popRef}>
            <button
              type="button"
              className={`exp-icon-btn${customizeOpen ? " active" : ""}`}
              title="View & organize workspaces"
              aria-label="View and organize workspaces"
              aria-expanded={customizeOpen}
              onClick={() => setCustomizeOpen((o) => !o)}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M2.5 4h11M2.5 8h11M2.5 12h11"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
                <circle cx="5.5" cy="4" r="1.4" fill="var(--rail-bg)" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="10.5" cy="8" r="1.4" fill="var(--rail-bg)" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="7" cy="12" r="1.4" fill="var(--rail-bg)" stroke="currentColor" strokeWidth="1.3" />
              </svg>
            </button>
            {customizeOpen && (
              <div className="exp-popover" role="dialog" aria-label="Explorer view options">
                <div className="exp-pop-section">
                  <label htmlFor="exp-groupby">Group by</label>
                  <select
                    id="exp-groupby"
                    className="exp-select"
                    value={groupBy}
                    onChange={(e) => {
                      const next = e.target.value;
                      const patch: Partial<ExplorerPrefs> = { groupBy: next };
                      if (next === "none" || next === subGroupBy) patch.subGroupBy = "";
                      props.onUpdatePrefs(patch);
                    }}
                  >
                    <option value="group">Custom groups (folders)</option>
                    <option value="none">None (flat list)</option>
                    <option value="status">Connection status</option>
                    <option value="security">Security level</option>
                    <option value="auth">Authentication method</option>
                    {attrKeys.length > 0 && (
                      <optgroup label="Classification attributes">
                        {attrKeys.map((k) => (
                          <option key={k} value={`attr:${k}`}>
                            {formatAttributeLabel(k)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>

                <div className="exp-pop-section">
                  <label htmlFor="exp-sortby">Sort by</label>
                  <select
                    id="exp-sortby"
                    className="exp-select"
                    value={sortBy}
                    onChange={(e) => props.onUpdatePrefs({ sortBy: e.target.value })}
                  >
                    <option value="name">Name (A–Z)</option>
                    <option value="recent">Recently used</option>
                    <option value="host">Host URL</option>
                    <option value="manual">Manual order</option>
                  </select>
                </div>

                <div className="exp-pop-section">
                  <span className="exp-pop-label">Layout</span>
                  <label className="exp-toggle">
                    <input
                      type="checkbox"
                      checked={!!props.prefs.showDetails}
                      onChange={(e) => props.onUpdatePrefs({ showDetails: e.target.checked })}
                    />
                    <span>Show host &amp; details on rows</span>
                  </label>
                  <label className="exp-toggle">
                    <input
                      type="checkbox"
                      checked={!!props.prefs.showSubtree}
                      onChange={(e) => props.onUpdatePrefs({ showSubtree: e.target.checked })}
                    />
                    <span>Expandable workspace tree</span>
                  </label>
                  <label className="exp-toggle">
                    <input
                      type="checkbox"
                      checked={!!props.prefs.showTabs}
                      onChange={(e) => props.onUpdatePrefs({ showTabs: e.target.checked })}
                    />
                    <span>Show open workspace tabs</span>
                  </label>
                </div>

                <div className="exp-pop-actions">
                  <button
                    type="button"
                    className="exp-mini-btn"
                    onClick={() => {
                      setCustomizeOpen(false);
                      openCreateGroup("");
                    }}
                  >
                    + New group
                  </button>
                  {allGroupIds.length > 0 && (
                    <button
                      type="button"
                      className="exp-mini-btn"
                      onClick={() => {
                        toggleCollapseAll();
                        setCustomizeOpen(false);
                      }}
                    >
                      {allCollapsed ? "Expand all" : "Collapse all"}
                    </button>
                  )}
                  {selectable.length > 0 && (
                    <button
                      type="button"
                      className="exp-mini-btn"
                      onClick={() => {
                        handleConnectAll();
                        setCustomizeOpen(false);
                      }}
                    >
                      Connect all
                    </button>
                  )}
                </div>

                <details className="exp-pop-more">
                  <summary>More options</summary>
                  <div className="exp-pop-more-body">
                    {groupBy !== "none" && (
                      <div className="exp-pop-section">
                        <label htmlFor="exp-subgroup">Sub-group by</label>
                        <select
                          id="exp-subgroup"
                          className="exp-select"
                          value={subGroupBy}
                          onChange={(e) => props.onUpdatePrefs({ subGroupBy: e.target.value })}
                        >
                          <option value="">None</option>
                          {groupBy !== "group" && <option value="group">Custom group</option>}
                          {groupBy !== "status" && <option value="status">Connection status</option>}
                          {groupBy !== "security" && <option value="security">Security level</option>}
                          {groupBy !== "auth" && <option value="auth">Authentication method</option>}
                          {attrKeys.filter((k) => `attr:${k}` !== groupBy).length > 0 && (
                            <optgroup label="Classification attributes">
                              {attrKeys
                                .filter((k) => `attr:${k}` !== groupBy)
                                .map((k) => (
                                  <option key={k} value={`attr:${k}`}>
                                    {formatAttributeLabel(k)}
                                  </option>
                                ))}
                            </optgroup>
                          )}
                        </select>
                      </div>
                    )}

                    <div className="exp-pop-section">
                      <span className="exp-pop-label">Density</span>
                      <div className="exp-seg">
                        <button
                          type="button"
                          className={props.prefs.density !== "compact" ? "active" : ""}
                          onClick={() => props.onUpdatePrefs({ density: "comfortable" })}
                        >
                          Comfortable
                        </button>
                        <button
                          type="button"
                          className={props.prefs.density === "compact" ? "active" : ""}
                          onClick={() => props.onUpdatePrefs({ density: "compact" })}
                        >
                          Compact
                        </button>
                      </div>
                    </div>

                    <div className="exp-pop-section">
                      <label className="exp-toggle">
                        <input
                          type="checkbox"
                          checked={props.prefs.showHost}
                          onChange={(e) =>
                            props.onUpdatePrefs({
                              showHost: e.target.checked,
                              ...(e.target.checked ? { showDetails: true } : {}),
                            })
                          }
                        />
                        <span>Show host URL</span>
                      </label>
                      <label className="exp-toggle">
                        <input
                          type="checkbox"
                          checked={props.prefs.showStatus}
                          onChange={(e) => props.onUpdatePrefs({ showStatus: e.target.checked })}
                        />
                        <span>Show connection status</span>
                      </label>
                      <label className="exp-toggle">
                        <input
                          type="checkbox"
                          checked={props.prefs.showAuth}
                          onChange={(e) =>
                            props.onUpdatePrefs({
                              showAuth: e.target.checked,
                              ...(e.target.checked ? { showDetails: true } : {}),
                            })
                          }
                        />
                        <span>Show auth method</span>
                      </label>
                      <label className="exp-toggle">
                        <input
                          type="checkbox"
                          checked={!!props.prefs.showHidden}
                          onChange={(e) => props.onUpdatePrefs({ showHidden: e.target.checked })}
                        />
                        <span>Show hidden workspaces</span>
                      </label>
                    </div>

                    {attrKeys.length > 0 && (
                      <div className="exp-pop-section">
                        <span className="exp-pop-label">Inline attribute badges</span>
                        <div className="exp-pill-wrap">
                          {attrKeys.map((k) => {
                            const on = (props.prefs.badgeAttributes ?? []).includes(k);
                            return (
                              <button
                                key={k}
                                type="button"
                                className={`exp-mini-pill${on ? " active" : ""}`}
                                onClick={() => {
                                  toggleBadgeAttr(k);
                                  if (!on && !props.prefs.showDetails) {
                                    props.onUpdatePrefs({
                                      showDetails: true,
                                      badgeAttributes: [...(props.prefs.badgeAttributes ?? []), k],
                                    });
                                  }
                                }}
                              >
                                {formatAttributeLabel(k)}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </details>
              </div>
            )}
          </div>
          <button
            type="button"
            className="exp-icon-btn"
            title={`Hide sidebar (${isMac ? "⌘B" : "Ctrl+B"})`}
            aria-label="Hide sidebar"
            onClick={props.onCollapseSidebar}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
              <path d="M6 2.5v11" stroke="currentColor" strokeWidth="1.3" />
              <path d="M11 6.5 9.2 8 11 9.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      </div>

      {createGroupState && (
        <div className="exp-create-group" role="region" aria-label="Create group">
          <div className="exp-create-group-head">
            <span>
              {createGroupState.parentPath
                ? `Subgroup in ${createGroupState.parentPath}`
                : createGroupState.assignProfile
                  ? "New group for workspace"
                  : "New group"}
            </span>
            <button
              type="button"
              className="exp-row-btn"
              aria-label="Close new group form"
              onClick={() => setCreateGroupState(null)}
            >
              ×
            </button>
          </div>
          <input
            ref={createInputRef}
            className="exp-inline-input"
            placeholder={createGroupState.parentPath ? "e.g. Prod, Dev, Staging" : "e.g. Core Datalake or Lake/Prod"}
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submitCreateGroup();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setCreateGroupState(null);
              }
            }}
          />
          <div className="exp-create-group-foot">
            <div className="exp-color-dots" role="radiogroup" aria-label="Group accent color">
              <button
                type="button"
                className={`exp-color-dot none${!newGroupColor ? " active" : ""}`}
                title="No color"
                aria-label="No color"
                aria-checked={!newGroupColor}
                role="radio"
                onClick={() => setNewGroupColor("")}
              />
              {palette.slice(0, 6).map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`exp-color-dot${newGroupColor === c ? " active" : ""}`}
                  style={{ background: c }}
                  title={c}
                  aria-label={c}
                  aria-checked={newGroupColor === c}
                  role="radio"
                  onClick={() => setNewGroupColor(c)}
                />
              ))}
            </div>
            <button
              type="button"
              className="exp-create-submit"
              disabled={!normalizeGroupPath(newGroupName)}
              onClick={submitCreateGroup}
            >
              Create
            </button>
          </div>
        </div>
      )}

      {(showSearch || groupBy !== "group" || subGroupBy) && (
        <div className="exp-search-wrap">
          {showSearch && (
            <div className="exp-search-row">
              <input
                type="search"
                className="exp-search"
                placeholder="Filter workspaces…"
                aria-label="Filter workspaces"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <button
                type="button"
                className={`exp-icon-btn exp-filter-toggle${showFilterPills ? " active" : ""}`}
                title="Filter by status or tag"
                aria-label="Toggle workspace filters"
                aria-expanded={showFilterPills}
                onClick={() => setFiltersOpen((o) => !o)}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M2.5 3.5h11l-4.2 5v4l-2.6-1.3V8.5l-4.2-5Z"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          )}
          {showFilterPills && (
            <div className="exp-filter-pills">
              {(["all", "connected", "pinned"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`exp-mini-pill${statusFilter === f && !selectedTag ? " active" : ""}`}
                  onClick={() => {
                    setStatusFilter(f);
                    setSelectedTag("");
                  }}
                >
                  {f === "all" ? "All" : f === "connected" ? "Live" : "Pinned"}
                </button>
              ))}
              {allTags.slice(0, 4).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`exp-mini-pill${selectedTag === t ? " active" : ""}`}
                  onClick={() => setSelectedTag((cur) => (cur === t ? "" : t))}
                >
                  #{t}
                </button>
              ))}
            </div>
          )}
          {(groupBy !== "group" || subGroupBy) && (
            <div className="exp-grouping-strip">
              <button
                type="button"
                className="exp-grouping-badge"
                title="Change grouping options"
                onClick={() => setCustomizeOpen(true)}
              >
                <span>
                  {formatGroupByLabel(groupBy)}
                  {subGroupBy ? ` › ${formatGroupByLabel(subGroupBy)}` : ""}
                </span>
              </button>
              <button
                type="button"
                className="exp-row-btn"
                title="Reset to custom groups"
                aria-label="Reset grouping to custom groups"
                onClick={() => props.onUpdatePrefs({ groupBy: "group", subGroupBy: "" })}
              >
                ×
              </button>
            </div>
          )}
        </div>
      )}

      <div className="rail-list exp-tree">
        {groupTree.map((node) => renderGroupNode(node, groupTree))}

        {selectable.length > 0 && filtered.length === 0 && (
          <div className="exp-empty">
            <div>No matching workspaces.</div>
            <button
              type="button"
              className="exp-inline-link"
              onClick={() => {
                setQuery("");
                setSelectedTag("");
                setStatusFilter("all");
                setFiltersOpen(false);
              }}
            >
              Clear filters
            </button>
          </div>
        )}

        {selectable.length === 0 && (
          <div className="exp-footer-actions">
            <button type="button" className="rail-item subtle" onClick={() => props.onAddWorkspace()}>
              <span aria-hidden="true">＋</span>
              <span className="name">Add workspace</span>
            </button>
          </div>
        )}
      </div>

      <div className="rail-spacer" />
      <div className="exp-app-nav">
        {enabled("O1") && <button className="rail-item" aria-current={props.activeAppView === "operations" ? "true" : undefined}
          onClick={() => props.onOpenAppView("operations")}>
          <span aria-hidden="true">▥</span><span className="name">Operations</span>
        </button>}
        <button
          type="button"
          className="rail-item"
          aria-current={props.activeAppView === "projects" ? "true" : undefined}
          onClick={() => props.onOpenAppView("projects")}
          title="Local Databricks Projects, Asset Bundles, Git & Stage-Gated Promotion"
        >
          <span aria-hidden="true">◩</span>
          <span className="name">Projects &amp; Deploy</span>
        </button>
        <CloudStatusIndicator
          active={props.activeAppView === "status"}
          onOpen={() => props.onOpenAppView("status")}
        />
        <button
          type="button"
          className="rail-item"
          aria-current={props.activeAppView === "profiles" ? "true" : undefined}
          onClick={() => props.onOpenAppView("profiles")}
        >
          <span className="name">Manage workspaces</span>
        </button>
        <button
          type="button"
          className="rail-item"
          aria-current={props.activeAppView === "settings" ? "true" : undefined}
          onClick={() => props.onOpenAppView("settings")}
        >
          <span className="name">Settings</span>
        </button>
      </div>
      <div className="rail-foot">
        {props.cli ? (props.cli.found ? `Databricks CLI ${props.cli.version || ""}` : "Databricks CLI not found") : "\u00a0"}
      </div>

      <div
        className="exp-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize workspace sidebar"
        title="Drag to resize sidebar (double-click to reset)"
        onMouseDown={startResize}
        onDoubleClick={resetSidebarWidth}
      />

      {contextMenu && menuPos && (
        <div
          ref={menuRef}
          className="exp-context-menu"
          role="menu"
          style={{ left: menuPos.left, top: menuPos.top }}
        >
          {contextMenu.kind === "group" && (
            <>
              <div className="exp-ctx-title">{contextMenu.node.fullPath || contextMenu.node.label}</div>

              {contextMenu.node.isCustom && contextMenu.node.fullPath && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="exp-ctx-item"
                    onClick={() => openCreateGroup(contextMenu.node.fullPath!)}
                  >
                    New subgroup…
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="exp-ctx-item"
                    onClick={() => {
                      const target = contextMenu.node.fullPath!;
                      setContextMenu(null);
                      props.onAddWorkspace(target);
                    }}
                  >
                    Add workspace here…
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="exp-ctx-item"
                    onClick={() => startRenameGroup(contextMenu.node.fullPath!)}
                  >
                    Rename group…
                  </button>
                </>
              )}

              {contextMenu.node.isUngrouped && (
                <button
                  type="button"
                  role="menuitem"
                  className="exp-ctx-item"
                  onClick={() => openCreateGroup("")}
                >
                  New group…
                </button>
              )}

              {contextMenu.node.totalCount > 0 && (
                <>
                  <div className="exp-ctx-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="exp-ctx-item"
                    onClick={() => handleConnectGroup(contextMenu.node)}
                  >
                    Connect all ({contextMenu.node.totalCount})
                  </button>
                  {contextMenu.node.connectedCount > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      className="exp-ctx-item"
                      onClick={() => handleDisconnectGroup(contextMenu.node)}
                    >
                      Disconnect all ({contextMenu.node.connectedCount})
                    </button>
                  )}
                </>
              )}

              {contextMenu.node.isCustom && contextMenu.node.fullPath && (
                <>
                  {contextMenu.siblingPaths.length > 1 && (
                    <>
                      <div className="exp-ctx-sep" />
                      <button
                        type="button"
                        role="menuitem"
                        className="exp-ctx-item"
                        disabled={contextMenu.siblingIndex <= 0}
                        onClick={() => {
                          setContextMenu(null);
                          handleReorderSiblingGroup(
                            contextMenu.siblingPaths,
                            contextMenu.siblingIndex,
                            contextMenu.siblingIndex - 1,
                          );
                        }}
                      >
                        Move group up
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="exp-ctx-item"
                        disabled={contextMenu.siblingIndex >= contextMenu.siblingPaths.length - 1}
                        onClick={() => {
                          setContextMenu(null);
                          handleReorderSiblingGroup(
                            contextMenu.siblingPaths,
                            contextMenu.siblingIndex,
                            contextMenu.siblingIndex + 1,
                          );
                        }}
                      >
                        Move group down
                      </button>
                    </>
                  )}

                  <div className="exp-ctx-sep" />
                  <div className="exp-ctx-section-label">Group color</div>
                  <div className="exp-ctx-colors">
                    <button
                      type="button"
                      className={`exp-color-dot none${!contextMenu.node.color ? " active" : ""}`}
                      title="No color"
                      aria-label="Clear group color"
                      onClick={() => handleSetGroupColor(contextMenu.node.fullPath!, "")}
                    />
                    {palette.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={`exp-color-dot${contextMenu.node.color?.toLowerCase() === c.toLowerCase() ? " active" : ""}`}
                        style={{ background: c }}
                        title={c}
                        aria-label={`Set group color ${c}`}
                        onClick={() => handleSetGroupColor(contextMenu.node.fullPath!, c)}
                      />
                    ))}
                  </div>

                  <div className="exp-ctx-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="exp-ctx-item danger"
                    title="Removes the group folder without deleting any workspaces"
                    onClick={() => handleDeleteGroup(contextMenu.node.fullPath!)}
                  >
                    Delete group
                  </button>
                </>
              )}
            </>
          )}

          {contextMenu.kind === "workspace" && (
            <>
              <div className="exp-ctx-title">{displayName(contextMenu.ws)}</div>
              <button
                type="button"
                role="menuitem"
                className="exp-ctx-item"
                onClick={() => {
                  const ws = contextMenu.ws;
                  setContextMenu(null);
                  props.onOpenWorkspace(ws, undefined, { inSplit: true });
                }}
              >
                Open in split view
              </button>
              <button
                type="button"
                role="menuitem"
                className="exp-ctx-item"
                onClick={() => {
                  const p = contextMenu.ws.profile.name;
                  const isConn = connections[p]?.status === "connected";
                  setContextMenu(null);
                  if (isConn) disconnectWorkspace(p);
                  else connectWorkspace(p, true);
                }}
              >
                {connections[contextMenu.ws.profile.name]?.status === "connected" ? "Disconnect" : "Connect"}
              </button>
              <button
                type="button"
                role="menuitem"
                className="exp-ctx-item"
                onClick={() => handleTogglePin(contextMenu.ws)}
              >
                {contextMenu.ws.meta.pinned ? "Unpin workspace" : "Pin to top"}
              </button>

              <div className="exp-ctx-sep" />
              <div className="exp-ctx-section-label">Move to group</div>
              <div className="exp-ctx-group-list">
                {existingGroups.map((g) => {
                  const current = normalizeGroupPath(contextMenu.ws.meta.group).toLowerCase() === g.toLowerCase();
                  const depth = g.split("/").length - 1;
                  return (
                    <button
                      key={g}
                      type="button"
                      role="menuitem"
                      className={`exp-ctx-item${current ? " active" : ""}`}
                      style={{ paddingLeft: 10 + depth * 12 }}
                      title={g}
                      onClick={() => handleMoveWorkspaceToGroup(contextMenu.ws, g)}
                    >
                      <span className="exp-ctx-check" aria-hidden="true">{current ? "✓" : ""}</span>
                      <span className="exp-ctx-label">{groupLeafName(g)}</span>
                    </button>
                  );
                })}
                {normalizeGroupPath(contextMenu.ws.meta.group) && (
                  <button
                    type="button"
                    role="menuitem"
                    className="exp-ctx-item muted"
                    onClick={() => handleMoveWorkspaceToGroup(contextMenu.ws, "")}
                  >
                    <span className="exp-ctx-check" aria-hidden="true" />
                    <span className="exp-ctx-label">Remove from group</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="exp-ctx-item accent"
                  onClick={() => openCreateGroup("", contextMenu.ws.profile.name)}
                >
                  <span className="exp-ctx-check" aria-hidden="true">+</span>
                  <span className="exp-ctx-label">New group…</span>
                </button>
              </div>

              <div className="exp-ctx-sep" />
              <button
                type="button"
                role="menuitem"
                className="exp-ctx-item"
                onClick={() => {
                  const ws = contextMenu.ws;
                  setContextMenu(null);
                  props.onConfigure(ws);
                }}
              >
                Configure workspace…
              </button>
            </>
          )}
        </div>
      )}
    </nav>
  );
});
