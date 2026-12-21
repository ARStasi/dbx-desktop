import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Events } from "@wailsio/runtime";
import { WorkspaceService, type AppStatus, type Completion, type Workspace } from "../bindings/dbx-desktop";
import type { ExplorerPrefs } from "../bindings/dbx-desktop/internal/settings/models";
import { capabilityHas, getCapabilityRecord, useCapabilityRecord } from "./access/useCapabilities";
import { useQuickLinks } from "./shared/useQuickLinks";
import { titles } from "./shared/perspectives";
import { enabled } from "./shared/features";
import type { ResourceRef } from "./shared/resource";
import { connectMany, connectWorkspace, getConnection } from "./workspaces/connectionStore";
import { displayName, errorText } from "./lib";
import { Splash } from "./Splash";
import {
  collectGroups,
  DEFAULT_EXPLORER_PREFS,
  DEFAULT_SIDEBAR_WIDTH,
  effectiveSecurity,
  isViewVisible,
  securityBadgeLabel,
  shouldShowSessionBar,
  type WorkspaceView,
} from "./workspaces/model";
import { WorkspaceExplorer } from "./workspaces/WorkspaceExplorer";
import { WorkspacePane } from "./workspaces/WorkspacePane";
import "./workspaces/workspaces.css";

const Operations = lazy(() => import("./operations/Operations").then((m) => ({ default: m.Operations })));
const DesktopSettings = lazy(() => import("./DesktopSettings").then((m) => ({ default: m.DesktopSettings })));
const Profiles = lazy(() => import("./Profiles").then((m) => ({ default: m.Profiles })));
const ProjectsView = lazy(() => import("./projects/ProjectsView").then((m) => ({ default: m.ProjectsView })));
const CloudStatus = lazy(() => import("./status/CloudStatus").then((m) => ({ default: m.CloudStatus })));
const WorkspaceConfigDialog = lazy(() =>
  import("./workspaces/WorkspaceConfigDialog").then((m) => ({ default: m.WorkspaceConfigDialog })),
);
const ScratchpadQuickSwitch = lazy(() =>
  import("./ScratchpadQuickSwitch").then((m) => ({ default: m.ScratchpadQuickSwitch })),
);
const GraduateScratchDialog = lazy(() =>
  import("./projects/ProjectDialogs").then((m) => ({ default: m.GraduateScratchDialog })),
);
const AddWorkspaceDialog = lazy(() => import("./dialogs").then((m) => ({ default: m.AddWorkspaceDialog })));
const RemoveWorkspaceDialog = lazy(() => import("./dialogs").then((m) => ({ default: m.RemoveWorkspaceDialog })));
const SigningInDialog = lazy(() => import("./dialogs").then((m) => ({ default: m.SigningInDialog })));

const PAGE_FALLBACK = <div className="empty" role="status">Loading…</div>;

type AppView = "operations" | "workspace" | "projects" | "profiles" | "status" | "settings";

type Dialog =
  | { kind: "add"; initialGroup?: string }
  | { kind: "configure"; ws: Workspace }
  | { kind: "remove"; ws: Workspace }
  | { kind: "signing-in"; ws: Workspace }
  | null;

const VALID_VIEWS = new Set<WorkspaceView>(["overview", "jobs", "data", "sql", "notebooks", "volumes", "secrets", "insights"]);

function normalizeView(v: string | undefined): WorkspaceView {
  if (v && VALID_VIEWS.has(v as WorkspaceView)) return v as WorkspaceView;
  return "overview";
}

function appViewTitle(v: AppView): string {
  switch (v) {
    case "operations":
      return "Operations";
    case "projects":
      return "Projects & Deploy";
    case "profiles":
      return "Manage workspaces";
    case "status":
      return "Cloud status";
    case "settings":
      return "Settings";
    default:
      return "";
  }
}

function QuickSwitchHost(props: {
  ws: Workspace;
  workspaces: Workspace[];
  showHidden: boolean;
  onClose: () => void;
  onOpenWorkspace: (ws: Workspace, view?: WorkspaceView, opts?: { inSplit?: boolean }) => void;
  onOpenProject: (projectId: string) => void;
  onOpenResource: (ref: ResourceRef) => void;
  onSelectFile: (ws: Workspace, f: { kind?: string; path: string; name: string }) => void;
}) {
  const { ws } = props;
  const quickSwitchCaps = useCapabilityRecord(ws.profile.name).caps;
  const quickLinks = useQuickLinks(
    enabled("X1") && getConnection(ws.profile.name).user === quickSwitchCaps?.user ? ws : undefined,
    quickSwitchCaps,
  );
  const quickSwitchCanSQL = isViewVisible(ws, "sql", (id, optIn) => capabilityHas(quickSwitchCaps, id, optIn));
  const commands = useMemo(() => {
    if (!enabled("X1") || !quickSwitchCaps || quickSwitchCaps.authError || getConnection(ws.profile.name).status !== "connected") {
      return [];
    }
    return [
      ...(Object.keys(titles) as WorkspaceView[])
        .filter((v) => isViewVisible(ws, v, (id, opt) => capabilityHas(quickSwitchCaps, id, opt)))
        .map((v) => ({ label: titles[v], kind: "View", run: () => props.onOpenWorkspace(ws, v) })),
      ...quickLinks.projects.map((project) => ({
        kind: "Project",
        label: project.name + " · " + project.activeStage,
        run: () => props.onOpenProject(project.id),
      })),
      ...quickLinks.resources.map((ref) => ({
        label: ref.id,
        kind: ref.kind,
        run: () => props.onOpenResource(ref),
      })),
    ];
  }, [ws, quickSwitchCaps, quickLinks.projects, quickLinks.resources, props.onOpenWorkspace, props.onOpenProject, props.onOpenResource]);

  return (
    <Suspense fallback={null}>
      <ScratchpadQuickSwitch
        key={JSON.stringify([ws.profile.name, quickSwitchCaps?.user, quickSwitchCaps?.workspaceId])}
        profile={ws.profile.name}
        canSQL={quickSwitchCanSQL}
        canNotebooks={isViewVisible(ws, "notebooks", () => true)}
        commands={commands}
        workspaces={props.workspaces}
        showHidden={props.showHidden}
        onClose={props.onClose}
        onSelectWorkspace={(target, opts) => {
          props.onClose();
          props.onOpenWorkspace(target, undefined, opts);
        }}
        onSelect={(f) => {
          props.onClose();
          props.onSelectFile(ws, f);
        }}
      />
    </Suspense>
  );
}

export default function App() {
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [explorerPrefs, setExplorerPrefs] = useState<ExplorerPrefs>(DEFAULT_EXPLORER_PREFS);
  const [loaded, setLoaded] = useState(false);

  const [appView, setAppView] = useState<AppView>("workspace");
  const [primaryProfile, setPrimaryProfile] = useState("");
  const [splitProfile, setSplitProfile] = useState("");
  const [openProfiles, setOpenProfiles] = useState<string[]>([]);
  const [workspaceViews, setWorkspaceViews] = useState<Record<string, WorkspaceView>>({});
  const [focusedProfile, setFocusedProfile] = useState("");

  const [, updateFeatures] = useState(0);
  const [operationsOpen, setOperationsOpen] = useState(false);
  const [destination, setDestination] = useState<ResourceRef>();
  const [backTitle, setBackTitle] = useState("");
  const [back, setBack] = useState<(() => void) | null>(null);
  const navigation = useRef(0);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [error, setError] = useState("");
  const [authEpoch, setAuthEpoch] = useState<Record<string, number>>({});
  const [completion, setCompletion] = useState<Completion | null>(null);
  const [sqlDraft, setSqlDraft] = useState<{ id: string; profile: string; sql: string } | null>(null);
  const [volumeTarget, setVolumeTarget] = useState<{ id: string; profile: string; path: string } | null>(null);
  const [graduateTarget, setGraduateTarget] = useState<{
    path: string;
    name: string;
    kind: "sql" | "notebook" | "python";
  } | null>(null);
  const [projectRequest, setProjectRequest] = useState<{ projectId: string; fileRelPath?: string } | null>(null);
  const [quickSwitchOpen, setQuickSwitchOpen] = useState(false);
  const [splash, setSplash] = useState(true);
  const appRef = useRef<HTMLDivElement>(null);

  const previewSidebarWidth = useCallback((w: number) => {
    appRef.current?.style.setProperty("--explorer-w", `${w}px`);
  }, []);

  const prefsRef = useRef(explorerPrefs);
  prefsRef.current = explorerPrefs;
  const bootstrapped = useRef(false);

  const savePrefs = useCallback((next: ExplorerPrefs) => {
    setExplorerPrefs(next);
    WorkspaceService.SaveExplorerPrefs(next).catch(() => {});
  }, []);

  const updatePrefs = useCallback(
    (patch: Partial<ExplorerPrefs>) => {
      const next: ExplorerPrefs = { ...prefsRef.current, ...patch };
      savePrefs(next);
    },
    [savePrefs],
  );

  const reload = useCallback(async () => {
    try {
      const [wsList, exp] = await Promise.all([
        WorkspaceService.ListWorkspaces(),
        WorkspaceService.ExplorerPrefs().catch(() => DEFAULT_EXPLORER_PREFS),
      ]);
      const list = wsList ?? [];
      setWorkspaces(list);
      setExplorerPrefs(exp);

      const selectable = list.filter((w) => !w.profile.isAccount);
      const validNames = new Set(selectable.map((w) => w.profile.name));

      // Seed per-workspace lastView from saved metadata without overwriting active in-memory views.
      setWorkspaceViews((cur) => {
        const next = { ...cur };
        for (const ws of selectable) {
          if (!next[ws.profile.name]) {
            next[ws.profile.name] = normalizeView(ws.meta.navigation?.lastView);
          }
        }
        return next;
      });

      const activeFromServer = list.find((w) => w.active && !w.profile.isAccount)?.profile.name ?? selectable[0]?.profile.name ?? "";

      if (!bootstrapped.current) {
        bootstrapped.current = true;
        const savedOpen = (exp.openWorkspaces ?? []).filter((p) => validNames.has(p));
        const initialPrimary = activeFromServer && validNames.has(activeFromServer) ? activeFromServer : savedOpen[0] ?? "";
        const initialOpen = initialPrimary
          ? savedOpen.includes(initialPrimary)
            ? savedOpen
            : [initialPrimary, ...savedOpen]
          : savedOpen;
        const initialSplit =
          exp.splitProfile && validNames.has(exp.splitProfile) && exp.splitProfile !== initialPrimary
            ? exp.splitProfile
            : "";
        if (initialSplit && !initialOpen.includes(initialSplit)) {
          initialOpen.push(initialSplit);
        }

        setPrimaryProfile(initialPrimary);
        setFocusedProfile(initialPrimary);
        setSplitProfile(initialSplit);
        setOpenProfiles(initialOpen);

        // Concurrently connect open auto-connect workspaces on startup.
        const autoTargets = selectable
          .filter((w) => !w.meta.hidden && !w.meta.manualConnect && (initialOpen.includes(w.profile.name) || w.meta.pinned))
          .map((w) => w.profile.name);
        if (autoTargets.length > 0) {
          connectMany(autoTargets).catch(() => {});
        }
      } else {
        // Reconcile after add/remove/edit.
        setOpenProfiles((cur) => {
          const kept = cur.filter((p) => validNames.has(p));
          if (kept.length === 0 && activeFromServer) return [activeFromServer];
          return kept;
        });
        setPrimaryProfile((cur) => {
          if (cur && validNames.has(cur)) return cur;
          return activeFromServer;
        });
        setSplitProfile((cur) => (cur && validNames.has(cur) ? cur : ""));
      }

      setError("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    WorkspaceService.Status(false).then(setStatus).catch((e) => setError(errorText(e)));
    reload();
  }, [reload]);

  const persistLayout = useCallback(
    (nextOpen: string[], nextSplit: string) => {
      updatePrefs({ openWorkspaces: nextOpen, splitProfile: nextSplit });
    },
    [updatePrefs],
  );

  const openWorkspace = useCallback(
    (ws: Workspace, view?: WorkspaceView, opts?: { inSplit?: boolean }) => {
      const profile = ws.profile.name;
      setDestination(undefined);
      setBack(null);
      const inSplit = !!opts?.inSplit;
      const targetView = view ?? workspaceViews[profile] ?? normalizeView(ws.meta.navigation?.lastView);

      setAppView("workspace");
      setFocusedProfile(profile);

      if (view) {
        setWorkspaceViews((cur) => ({ ...cur, [profile]: targetView }));
      }

      let nextOpen = openProfiles.includes(profile) ? openProfiles : [...openProfiles, profile];
      let nextPrimary = primaryProfile;
      let nextSplit = splitProfile;

      if (inSplit) {
        if (!primaryProfile || primaryProfile === profile) {
          nextPrimary = profile;
        } else {
          nextSplit = profile;
        }
      } else {
        if (splitProfile === profile) {
          // Clicking the split workspace promotes/focuses it cleanly without dropping the primary.
          nextSplit = primaryProfile && primaryProfile !== profile ? primaryProfile : "";
          nextPrimary = profile;
        } else {
          nextPrimary = profile;
        }
      }

      if (nextPrimary && !nextOpen.includes(nextPrimary)) nextOpen = [nextPrimary, ...nextOpen];
      if (nextSplit && !nextOpen.includes(nextSplit)) nextOpen = [...nextOpen, nextSplit];

      setOpenProfiles(nextOpen);
      setPrimaryProfile(nextPrimary);
      setSplitProfile(nextSplit);
      persistLayout(nextOpen, nextSplit);

      WorkspaceService.SetActive(nextPrimary).catch(() => {});
      WorkspaceService.PatchNavigation(profile, {
        lastView: targetView,
        expanded: !!ws.meta.navigation?.expanded,
        lastUsedAt: Date.now(),
      }).catch(() => {});

      // Connect this workspace on demand without blocking UI.
      if (!ws.meta.manualConnect) connectWorkspace(profile).catch(() => {});
    },
    [openProfiles, primaryProfile, splitProfile, workspaceViews, persistLayout],
  );

  const changeWorkspaceView = useCallback(
    (ws: Workspace, nextView: WorkspaceView) => {
      const profile = ws.profile.name;
      if (nextView !== "notebooks") {
        setDestination(undefined);
        setBack(null);
      }
      setWorkspaceViews((cur) => ({ ...cur, [profile]: nextView }));
      WorkspaceService.PatchNavigation(profile, {
        lastView: nextView,
        expanded: !!ws.meta.navigation?.expanded,
        lastUsedAt: Date.now(),
      }).catch(() => {});
    },
    [],
  );

  const closeWorkspaceTab = useCallback(
    (profile: string) => {
      setDestination(undefined);
      setBack(null);
      const nextOpen = openProfiles.filter((p) => p !== profile);
      let nextPrimary = primaryProfile;
      let nextSplit = splitProfile;

      if (nextSplit === profile) {
        nextSplit = "";
      }
      if (nextPrimary === profile) {
        if (nextSplit) {
          nextPrimary = nextSplit;
          nextSplit = "";
        } else {
          nextPrimary = nextOpen[0] ?? "";
        }
      }

      setOpenProfiles(nextOpen);
      setPrimaryProfile(nextPrimary);
      setSplitProfile(nextSplit);
      setFocusedProfile(nextPrimary);
      persistLayout(nextOpen, nextSplit);
      if (nextPrimary) {
        WorkspaceService.SetActive(nextPrimary).catch(() => {});
      }
    },
    [openProfiles, primaryProfile, splitProfile, persistLayout],
  );

  const swapPanes = useCallback(() => {
    if (!primaryProfile || !splitProfile) return;
    const nextPrimary = splitProfile;
    const nextSplit = primaryProfile;
    setPrimaryProfile(nextPrimary);
    setSplitProfile(nextSplit);
    setFocusedProfile(nextPrimary);
    persistLayout(openProfiles, nextSplit);
    WorkspaceService.SetActive(nextPrimary).catch(() => {});
  }, [primaryProfile, splitProfile, openProfiles, persistLayout]);

  const closeSplit = useCallback(() => {
    setSplitProfile("");
    setFocusedProfile(primaryProfile);
    persistLayout(openProfiles, "");
  }, [primaryProfile, openProfiles, persistLayout]);

  const toggleSplitButton = useCallback(() => {
    if (splitProfile) {
      closeSplit();
      return;
    }
    const candidate =
      openProfiles.find((p) => p !== primaryProfile) ??
      workspaces.find((w) => !w.profile.isAccount && !w.meta.hidden && w.profile.name !== primaryProfile)?.profile.name;
    if (!candidate) return;
    const ws = workspaces.find((w) => w.profile.name === candidate);
    if (ws) openWorkspace(ws, undefined, { inSplit: true });
  }, [splitProfile, closeSplit, openProfiles, primaryProfile, workspaces, openWorkspace]);

  const toggleExpandInExplorer = useCallback((ws: Workspace) => {
    const profile = ws.profile.name;
    const nextExpanded = !ws.meta.navigation?.expanded;
    setWorkspaces((list) =>
      list.map((w) =>
        w.profile.name === profile
          ? { ...w, meta: { ...w.meta, navigation: { ...(w.meta.navigation ?? {}), expanded: nextExpanded } } }
          : w,
      ),
    );
    WorkspaceService.PatchNavigation(profile, {
      lastView: ws.meta.navigation?.lastView || "overview",
      expanded: nextExpanded,
      lastUsedAt: ws.meta.navigation?.lastUsedAt || 0,
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const offSettings = Events.On("desktop-settings", () => setAppView("settings"));
    const offCompletion = Events.On("completion-open", async (event) => {
      const c = event.data;
      if (c.kind === "operations" && enabled("O1") && enabled("X2")) { setAppView("operations"); return; }
      if (c.kind !== "sql" && c.kind !== "notebooks") return;
      try {
        const wsList = (await WorkspaceService.ListWorkspaces()) ?? [];
        const ws = wsList.find((w) => w.profile.name === c.profile);
        if (ws) {
          openWorkspace(ws, c.kind);
          setCompletion(c);
        }
      } catch (e) {
        setError(errorText(e));
      }
    });
    return () => {
      offSettings();
      offCompletion();
    };
  }, [openWorkspace]);

  const run = useCallback(async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setError("");
    } catch (e) {
      setError(errorText(e));
    }
    await reload();
  }, [reload]);

  const signIn = useCallback(async (ws: Workspace, fn: (profile: string) => Promise<void>) => {
    setDialog({ kind: "signing-in", ws });
    await run(() => fn(ws.profile.name));
    setDialog(null);
    setAuthEpoch((epochs) => ({ ...epochs, [ws.profile.name]: (epochs[ws.profile.name] ?? 0) + 1 }));
    connectWorkspace(ws.profile.name, true).catch(() => {});
  }, [run]);

  const handleReauthenticate = useCallback(
    (ws: Workspace) => signIn(ws, WorkspaceService.Reauthenticate),
    [signIn],
  );
  const handleConfigureWorkspace = useCallback((ws: Workspace) => setDialog({ kind: "configure", ws }), []);
  const handleAddWorkspace = useCallback((initialGroup?: string) => setDialog({ kind: "add", initialGroup }), []);
  const handleOpenAppView = useCallback((v: AppView) => setAppView(v), []);
  const handleCollapseSidebar = useCallback(() => updatePrefs({ sidebarCollapsed: true }), [updatePrefs]);
  const handleExpandSidebar = useCallback(() => updatePrefs({ sidebarCollapsed: false }), [updatePrefs]);
  const handleOpenTableInSQL = useCallback(
    (ws: Workspace, sql: string, inSplit?: boolean) => {
      openWorkspace(ws, "sql", { inSplit });
      setSqlDraft({ id: crypto.randomUUID(), profile: ws.profile.name, sql });
    },
    [openWorkspace],
  );
  const handleOpenVolumePath = useCallback(
    (ws: Workspace, path: string, inSplit?: boolean) => {
      openWorkspace(ws, "volumes", { inSplit });
      setVolumeTarget({ id: crypto.randomUUID(), profile: ws.profile.name, path });
    },
    [openWorkspace],
  );
  const handleOpenInSplit = useCallback(
    (target: Workspace) => openWorkspace(target, undefined, { inSplit: true }),
    [openWorkspace],
  );
  const handleSwitchPaneWorkspace = useCallback(
    (slot: "primary" | "split" | "hidden", target: Workspace) => {
      if (slot === "split") {
        if (target.profile.name === primaryProfile) {
          swapPanes();
        } else {
          openWorkspace(target, undefined, { inSplit: true });
        }
      } else {
        openWorkspace(target);
      }
    },
    [primaryProfile, swapPanes, openWorkspace],
  );
  const handleOpenSearch = useCallback((profile: string) => {
    setFocusedProfile(profile);
    setQuickSwitchOpen(true);
  }, []);
  const handlePaneOpenInSQL = useCallback(
    (ws: Workspace, sql: string) => {
      changeWorkspaceView(ws, "sql");
      setSqlDraft({ id: crypto.randomUUID(), profile: ws.profile.name, sql });
    },
    [changeWorkspaceView],
  );
  const handlePaneOpenVolume = useCallback(
    (ws: Workspace, path: string) => {
      changeWorkspaceView(ws, "volumes");
      setVolumeTarget({ id: crypto.randomUUID(), profile: ws.profile.name, path });
    },
    [changeWorkspaceView],
  );
  const handleOpenProjects = useCallback((id?: string) => {
    setProjectRequest(id ? { projectId: id } : null);
    setAppView("projects");
  }, []);
  const handleOpenOperations = useCallback(() => setAppView("operations"), []);
  const handleOpenSqlFile = useCallback(
    (ws: Workspace, f: { path: string; name: string }) => {
      changeWorkspaceView(ws, "sql");
      setCompletion({
        id: crypto.randomUUID(),
        kind: "sql",
        profile: ws.profile.name,
        path: f.path,
        name: f.name,
        status: "finished",
      });
    },
    [changeWorkspaceView],
  );
  const handleGraduateFile = useCallback(
    (req: { path: string; name: string; kind: "sql" | "notebook" | "python" }) => setGraduateTarget(req),
    [],
  );
  const handleFocusPane = useCallback((profile: string) => setFocusedProfile(profile), []);
  const handleQuickSwitchSelectFile = useCallback(
    (ws: Workspace, f: { kind?: string; path: string; name: string }) => {
      const targetKind: WorkspaceView = f.kind === "sql" ? "sql" : "notebooks";
      openWorkspace(ws, targetKind);
      setCompletion({
        id: crypto.randomUUID(),
        kind: targetKind,
        profile: ws.profile.name,
        path: f.path,
        name: f.name,
        status: "finished",
      });
    },
    [openWorkspace],
  );
  const handleCloseQuickSwitch = useCallback(() => setQuickSwitchOpen(false), []);

  // Global Cmd/Ctrl+K opens Quick Jump; Cmd/Ctrl+B toggles the workspace sidebar.
  useEffect(() => {
    const isMac = navigator.userAgent.includes("Mac");
    const onKey = (e: KeyboardEvent) => {
      if (!(isMac ? e.metaKey : e.ctrlKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        if (!focusedProfile && !primaryProfile) return;
        e.preventDefault();
        setQuickSwitchOpen((o) => !o);
      } else if (key === "b") {
        e.preventDefault();
        updatePrefs({ sidebarCollapsed: !prefsRef.current.sidebarCollapsed });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focusedProfile, primaryProfile, updatePrefs]);

  const cli = status?.cli;
  const cliReady = !!cli?.found && !cli.legacy;
  const palette = status?.palette ?? [];
  const selectable = useMemo(() => workspaces.filter((w) => !w.profile.isAccount), [workspaces]);
  const existingGroups = useMemo(
    () => collectGroups(selectable, explorerPrefs.customGroups),
    [selectable, explorerPrefs.customGroups],
  );
  const wsByProfile = useMemo(() => {
    const map = new Map<string, Workspace>();
    for (const w of workspaces) map.set(w.profile.name, w);
    return map;
  }, [workspaces]);

  const openWorkspaceObjects = useMemo(
    () => openProfiles.map((p) => wsByProfile.get(p)).filter((w): w is Workspace => !!w),
    [openProfiles, wsByProfile],
  );

  const primaryWs = primaryProfile ? wsByProfile.get(primaryProfile) : undefined;
  const splitWs = splitProfile && splitProfile !== primaryProfile ? wsByProfile.get(splitProfile) : undefined;
  const quickSwitchWs = (focusedProfile ? wsByProfile.get(focusedProfile) : undefined) ?? primaryWs;

  const openResource = useCallback(async (ref: ResourceRef) => {
    const seq = ++navigation.current;
    const ws = wsByProfile.get(ref.profile);
    const conn = getConnection(ref.profile);
    const view = ref.kind === "table" ? "data" : ref.kind === "insights" ? "insights" : "jobs";
    const origin = document.activeElement;
    if (!ws || conn.status !== "connected" || conn.user !== ref.user ||
      !isViewVisible(ws, view, (id, opt) => capabilityHas(getCapabilityRecord(ref.profile).caps, id, opt))) {
      setError("Connect the target profile and check access to this view.");
      return;
    }
    try {
      await WorkspaceService.VerifyResource(ref.profile, ref.user, ref.workspaceId, view);
      if (navigation.current !== seq || getConnection(ref.profile) !== conn) return;
      setError("");
      openWorkspace(ws, view);
      setBackTitle(appView === "workspace" && primaryWs ? displayName(primaryWs) : appViewTitle(appView));
      setBack(() => () => {
        setAppView(appView);
        setPrimaryProfile(primaryProfile);
        setFocusedProfile(focusedProfile);
        setSplitProfile(splitProfile);
        setWorkspaceViews(workspaceViews);
        persistLayout(openProfiles.includes(ref.profile) ? openProfiles : [...openProfiles,ref.profile],splitProfile);
        WorkspaceService.PatchNavigation(ref.profile, {
          lastView: workspaceViews[ref.profile] ?? normalizeView(ws.meta.navigation?.lastView),
          expanded: !!ws.meta.navigation?.expanded,
          lastUsedAt: Date.now(),
        }).catch(() => {});
        setDestination(undefined);
        setBack(null);
        if (primaryProfile) WorkspaceService.SetActive(primaryProfile).catch(() => {});
        requestAnimationFrame(() => { if (origin instanceof HTMLElement) origin.focus({ preventScroll: true }); });
      });
      setDestination(ref);
    } catch (err) {
      if (seq === navigation.current) setError(errorText(err));
    }
  }, [wsByProfile, openWorkspace, appView, primaryWs, primaryProfile, focusedProfile, splitProfile, workspaceViews, persistLayout, openProfiles]);

  useEffect(() => {
    navigation.current++;
    if (appView === "operations") setOperationsOpen(true);
    if (appView !== "workspace") {
      setDestination(undefined);
      setBack(null);
    }
  }, [appView, primaryProfile, splitProfile, workspaceViews]);

  const closeAndReload = () => {
    setDialog(null);
    reload();
  };

  const sidebarCollapsed = !!explorerPrefs.sidebarCollapsed && selectable.length > 0;
  const showSessionBar = shouldShowSessionBar(openWorkspaceObjects.length, explorerPrefs.showTabs);
  const effectiveSidebarWidth = explorerPrefs.sidebarWidth || DEFAULT_SIDEBAR_WIDTH;
  const isMac = navigator.userAgent.includes("Mac");

  return (
    <div
      ref={appRef}
      className={`app multi-ws${sidebarCollapsed ? " sidebar-collapsed" : ""}`}
      style={{
        ["--ws" as string]: primaryWs?.meta.color ?? "var(--border)",
        ["--explorer-w" as string]: `${effectiveSidebarWidth}px`,
      }}
    >
      {!sidebarCollapsed && (
        <WorkspaceExplorer
          workspaces={workspaces}
          prefs={explorerPrefs}
          palette={palette}
          primaryProfile={primaryProfile}
          splitProfile={splitWs ? splitWs.profile.name : ""}
          activeAppView={appView}
          workspaceViews={workspaceViews}
          authEpoch={authEpoch}
          cli={cli}
          onUpdatePrefs={updatePrefs}
          onPreviewSidebarWidth={previewSidebarWidth}
          onCollapseSidebar={handleCollapseSidebar}
          onOpenWorkspace={openWorkspace}
          onOpenTableInSQL={handleOpenTableInSQL}
          onOpenVolumePath={handleOpenVolumePath}
          onToggleExpand={toggleExpandInExplorer}
          onConfigure={handleConfigureWorkspace}
          onSignIn={handleReauthenticate}
          onAddWorkspace={handleAddWorkspace}
          onOpenAppView={handleOpenAppView}
          onWorkspaceMutated={reload}
        />
      )}

      <div className="main">
        {showSessionBar && (
          <div className="ws-session-bar" role="region" aria-label="Open workspaces">
            {sidebarCollapsed && (
              <button
                type="button"
                className="btn small ws-pane-icon-btn"
                title={`Show sidebar (${isMac ? "⌘B" : "Ctrl+B"})`}
                aria-label="Show workspace sidebar"
                onClick={() => updatePrefs({ sidebarCollapsed: false })}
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
            <div className="ws-session-tabs" role="tablist" aria-label="Open workspace sessions">
              {openWorkspaceObjects.map((ws) => {
                const p = ws.profile.name;
                const isPrim = appView === "workspace" && p === primaryProfile;
                const isSpl = appView === "workspace" && p === splitWs?.profile.name;
                const sec = effectiveSecurity(ws.meta);
                const secLabel = securityBadgeLabel(sec, ws.meta.prod);
                return (
                  <div
                    key={p}
                    role="tab"
                    tabIndex={0}
                    aria-selected={isPrim || isSpl}
                    className={`ws-session-tab${isPrim ? " active" : ""}${isSpl ? " split" : ""}`}
                    style={{ ["--tab-ws" as string]: ws.meta.color || "var(--border)" }}
                    title={`${displayName(ws)} (Shift+click to open in split view)`}
                    onClick={(e) => openWorkspace(ws, undefined, { inSplit: e.shiftKey })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openWorkspace(ws, undefined, { inSplit: e.shiftKey });
                      }
                    }}
                  >
                    <span className="ws-session-tab-name">{displayName(ws)}</span>
                    {secLabel && (
                      <span className={`badge ${sec.readOnly ? "ro" : sec.level === "elevated" ? "warn" : "prod"}`}>
                        {sec.readOnly ? "RO" : secLabel}
                      </span>
                    )}
                    <button
                      type="button"
                      className="ws-session-tab-close"
                      aria-label={`Close ${displayName(ws)} tab`}
                      onClick={(e) => {
                        e.stopPropagation();
                        closeWorkspaceTab(p);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="ws-workbench-actions">
              {selectable.length >= 2 && (
                <button
                  type="button"
                  className={`btn small${splitWs ? " primary" : ""}`}
                  title={splitWs ? "Close side-by-side split view" : "View two workspaces side-by-side"}
                  onClick={toggleSplitButton}
                >
                  {splitWs ? "Exit split" : "◫ Split"}
                </button>
              )}
            </div>
          </div>
        )}

        {sidebarCollapsed && !showSessionBar && (appView !== "workspace" || !primaryWs) && (
          <div className="collapsed-app-bar">
            <button
              type="button"
              className="btn small ws-pane-icon-btn"
              title={`Show sidebar (${isMac ? "⌘B" : "Ctrl+B"})`}
              aria-label="Show workspace sidebar"
              onClick={() => updatePrefs({ sidebarCollapsed: false })}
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
            {primaryWs && appView !== "workspace" && (
              <button type="button" className="btn small" onClick={() => setAppView("workspace")}>
                ← {displayName(primaryWs)}
              </button>
            )}
            {appView !== "workspace" && <span className="collapsed-app-title">{appViewTitle(appView)}</span>}
          </div>
        )}

        {cli && !cliReady && appView === "workspace" && (
          <div className="page" style={{ padding: "12px 18px 0" }}>
            <div className="notice" role="status">
              <div>
                <strong>
                  {cli.found
                    ? `Databricks CLI ${cli.version} is too old for browser sign-in`
                    : "The Databricks CLI is not installed"}
                </strong>
                <div>Browser sign-in needs the current CLI. Install it with:</div>
                {(cli.installHelp ?? []).map((s) => (
                  <div key={s.label}>
                    <code className="mono">{s.command}</code>
                  </div>
                ))}
              </div>
              <button
                className="btn"
                onClick={() => WorkspaceService.Status(true).then(setStatus).catch((e) => setError(errorText(e)))}
              >
                Check again
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="page" style={{ padding: "12px 18px 0" }}>
            <div className="notice error" role="alert">
              <span>{error}</span>
              <button className="btn small" onClick={() => setError("")}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        {enabled("O1") && (operationsOpen || appView === "operations" || (enabled("X2") && localStorage.getItem("dbx.watch.enabled") === "true")) &&
          <main className="content" hidden={appView !== "operations"}>
            <Suspense fallback={PAGE_FALLBACK}>
              <Operations workspaces={selectable} visible={appView === "operations"} onOpen={openResource} />
            </Suspense>
          </main>}
        {appView === "workspace" && destination?.profile === primaryProfile && back &&
          <div className="resource-back"><button className="btn small" onClick={back}>← Back to {backTitle}</button></div>}

        {/* Mounted simultaneously for every open workspace so switching workspaces or
            toggling split view never drops SQL results, Python sessions, or paths. */}
        <div
          className={`ws-panes${splitWs ? " is-split" : ""}`}
          hidden={appView !== "workspace" || !primaryWs}
        >
          {openWorkspaceObjects.map((ws) => {
            const p = ws.profile.name;
            const slot: "primary" | "split" | "hidden" =
              appView !== "workspace"
                ? "hidden"
                : p === primaryProfile
                  ? "primary"
                  : p === splitWs?.profile.name
                    ? "split"
                    : "hidden";
            const wsView = workspaceViews[p] ?? normalizeView(ws.meta.navigation?.lastView);
            return (
              <WorkspacePane
                key={p}
                workspace={ws}
                workspaces={workspaces}
                slot={slot}
                otherPaneProfile={slot === "primary" ? splitWs?.profile.name : primaryProfile}
                isSplitActive={!!splitWs}
                canSplit={selectable.length >= 2}
                showSessionBar={showSessionBar}
                showHidden={!!explorerPrefs.showHidden}
                sidebarCollapsed={sidebarCollapsed && !showSessionBar}
                view={wsView}
                authEpoch={authEpoch[p] ?? 0}
                completion={completion?.profile === p ? completion : null}
                onOpenResource={openResource}
                onOpenProjects={handleOpenProjects}
                onOpenOperations={handleOpenOperations}
                onOpenSqlFile={handleOpenSqlFile}
                target={destination?.profile === p ? destination : undefined}
                onBack={destination?.profile === p ? back ?? undefined : undefined}
                sqlDraft={sqlDraft?.profile === p ? sqlDraft : null}
                volumeTarget={volumeTarget?.profile === p ? volumeTarget : null}
                onChangeView={changeWorkspaceView}
                onSwitchWorkspace={handleSwitchPaneWorkspace}
                onOpenInSplit={handleOpenInSplit}
                onToggleSplit={toggleSplitButton}
                onExpandSidebar={handleExpandSidebar}
                onAddWorkspace={handleAddWorkspace}
                onConfigure={handleConfigureWorkspace}
                onSignIn={handleReauthenticate}
                onOpenSearch={handleOpenSearch}
                onOpenInSQL={handlePaneOpenInSQL}
                onOpenVolume={handlePaneOpenVolume}
                onGraduateFile={handleGraduateFile}
                onSwapPanes={swapPanes}
                onCloseSplit={closeSplit}
                onFocusPane={handleFocusPane}
              />
            );
          })}
        </div>

        <main
          className={`content${appView === "projects" ? " flush" : ""}`}
          hidden={appView === "operations" || (appView === "workspace" && !!primaryWs)}
        >
          <Suspense fallback={PAGE_FALLBACK}>
            {appView === "projects" ? (
              <ProjectsView
                workspaces={workspaces}
                initialRequest={projectRequest}
                onConsumeRequest={() => setProjectRequest(null)}
              />
            ) : appView === "settings" ? (
              <DesktopSettings onFeaturesChanged={() => {
                updateFeatures(n => n + 1);
                if (!enabled("O1")) setOperationsOpen(false);
              }} />
            ) : appView === "status" ? (
              <CloudStatus />
            ) : appView === "profiles" ? (
              <Profiles
                workspaces={workspaces}
                customGroups={explorerPrefs.customGroups}
                configPath={status?.configPath ?? ""}
                cliReady={cliReady}
                onAdd={() => setDialog({ kind: "add" })}
                onEdit={(ws) => setDialog({ kind: "configure", ws })}
                onRemove={(ws) => setDialog({ kind: "remove", ws })}
                onSignIn={(ws) => signIn(ws, WorkspaceService.Reauthenticate)}
                onSwitchToOAuth={(ws) => signIn(ws, WorkspaceService.SwitchToOAuth)}
                onSetDefault={(ws) => run(() => WorkspaceService.SetDefaultProfile(ws.profile.name))}
                onOpenWorkspace={(ws, inSplit) => openWorkspace(ws, undefined, { inSplit })}
                onReload={reload}
              />
            ) : loaded && selectable.length === 0 ? (
              <div className="welcome">
                <h1>Add your first workspace</h1>
                <p className="muted">
                  Sign in to a Databricks workspace to get started. It is saved as a profile in your Databricks config
                  file, so the CLI can use it too.
                </p>
                <button className="btn primary" onClick={() => setDialog({ kind: "add" })}>
                  Add workspace
                </button>
              </div>
            ) : loaded && !primaryWs ? (
              <div className="welcome">
                <h1>Select a workspace</h1>
                <p className="muted">
                  Choose any workspace from the explorer to open it, or Shift+click to view two workspaces side-by-side.
                </p>
              </div>
            ) : null}
          </Suspense>
        </main>
      </div>

      <Suspense fallback={null}>
        {dialog?.kind === "add" && (
          <AddWorkspaceDialog
            cliReady={cliReady}
            existingGroups={existingGroups}
            initialGroup={dialog.initialGroup}
            onClose={() => setDialog(null)}
            onAdded={async (addedProfile) => {
              setDialog(null);
              await reload();
              if (addedProfile) {
                const list = (await WorkspaceService.ListWorkspaces()) ?? [];
                const ws = list.find((w) => w.profile.name === addedProfile);
                if (ws) openWorkspace(ws, "overview");
              }
            }}
          />
        )}
        {dialog?.kind === "configure" && (
          <WorkspaceConfigDialog
            workspace={dialog.ws}
            palette={palette}
            existingGroups={existingGroups}
            cliReady={cliReady}
            onSignIn={handleReauthenticate}
            onSwitchToOAuth={(ws) => signIn(ws, WorkspaceService.SwitchToOAuth)}
            onSetDefault={(ws) => run(() => WorkspaceService.SetDefaultProfile(ws.profile.name))}
            onClose={() => setDialog(null)}
            onSaved={closeAndReload}
          />
        )}
        {dialog?.kind === "remove" && (
          <RemoveWorkspaceDialog
            workspace={dialog.ws}
            configPath={status?.configPath ?? ""}
            onClose={() => setDialog(null)}
            onRemoved={closeAndReload}
          />
        )}
        {dialog?.kind === "signing-in" && <SigningInDialog host={dialog.ws.profile.host} />}
        {graduateTarget && (
          <GraduateScratchDialog
            sourcePath={graduateTarget.path}
            sourceName={graduateTarget.name}
            kind={graduateTarget.kind}
            onClose={() => setGraduateTarget(null)}
            onGraduated={(projectId, relPath) => {
              setGraduateTarget(null);
              setProjectRequest({ projectId, fileRelPath: relPath });
              setAppView("projects");
            }}
          />
        )}
      </Suspense>
      {quickSwitchOpen && quickSwitchWs && (
        <QuickSwitchHost
          ws={quickSwitchWs}
          workspaces={workspaces}
          showHidden={!!explorerPrefs.showHidden}
          onClose={handleCloseQuickSwitch}
          onOpenWorkspace={openWorkspace}
          onOpenProject={handleOpenProjects}
          onOpenResource={openResource}
          onSelectFile={handleQuickSwitchSelectFile}
        />
      )}
      {splash && <Splash ready={loaded} onDone={() => setSplash(false)} />}
    </div>
  );
}
