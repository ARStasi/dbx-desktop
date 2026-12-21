import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Events } from "@wailsio/runtime";
import {
  NotebookService,
  DesktopService,
  SecretService,
  type Completion,
  type CellRun,
  type Cluster,
  type NotebookTab,
  type RemoteFile,
  type Workspace,
} from "../../bindings/dbx-desktop";
import type { File as NotebookFile, HistoryEntry } from "../../bindings/dbx-desktop/internal/queries/models";
import { ConfirmDialog } from "../dialogs";
import { GenieIcon, GeniePanel, type GenieContextBadge, type GenieRunContext } from "../genie/GeniePanel";
import { notebookCellSourceFromBlock, type GenieMode } from "../genie/model";
import { displayName, errorText, relativeTime, shortHost, stateLabel } from "../lib";
import { classify, type Risk } from "../sqlsplit";
import { effectiveSecurity, isSqlBlocked, needsSqlConfirm, requiresTypedConfirmation } from "../workspaces/model";
import { catalogSnippet, type CatalogItem } from "../sql/catalogs";
import { CatalogTree } from "../sql/CatalogTree";
import { HistoryPanel } from "../sql/HistoryPanel";
import { pythonDbutilsSnippet } from "../secrets/model";
import { NotebookSecretsPanel } from "../secrets/NotebookSecretsPanel";
import { CreateSecretDialog } from "../secrets/SecretDialogs";
import { PlaceBanner, ScratchPanel, TagBar } from "../sql/ScratchFiles";
import { DeleteDialog } from "../sql/SqlView";
import { ConflictDialog, ConvertToLocalDialog, NOTEBOOKS, SaveToWorkspaceDialog, WorkspacePanel, WsIcon } from "../sql/WorkspaceFiles";
import { CellEditor, type CellEditorHandle } from "./CellEditor";
import { CellOutput, type CellRunState } from "./CellOutput";
import { languageOf, planCell } from "./command";
import { HEADER, newCell, notebookToScript, parseNotebook, serializeNotebook, type Cell } from "./format";
import { enabled } from "../shared/features";
import { Outline } from "./NotebookOutline";
import { Markdown } from "./Markdown";
import { ScriptEditor, type ScriptEditorHandle } from "./ScriptEditor";

interface Tab {
  path: string;
  name: string;
  format: "notebook" | "script";
  cells: Cell[];
  /** Raw text for plain Python scripts (not wrapped in Databricks notebook headers). */
  scriptContent: string;
  /** The source last written to or read from the file. */
  saved: string;
  hash: string;
  tags: string[];
  /** True while the tab holds changes not yet written to the file. */
  dirty: boolean;
  remote?: RemoteFile;
}

function serializeTab(t: Tab): string {
  return t.format === "script" ? t.scriptContent : serializeNotebook(t.cells);
}

function isNotebookSource(text: string): boolean {
  const first = text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n").split("\n")[0] ?? "";
  return first.trim() === HEADER;
}

function toTab(t: NotebookTab): Tab {
  const format: "notebook" | "script" = t.format === "script" ? "script" : "notebook";
  return {
    path: t.file.path,
    name: t.file.name,
    format,
    cells: format === "notebook" ? parseNotebook(t.content) : [newCell(t.content)],
    scriptContent: format === "script" ? t.content : "",
    saved: t.content,
    hash: t.hash ?? "",
    tags: t.tags ?? t.file.tags ?? [],
    dirty: false,
    remote: t.remote ?? undefined,
  };
}

function scriptRunKey(path: string): string {
  return `script:${path}`;
}

type Side = "outline" | "catalog" | "secrets" | "scratch" | "workspace" | "history";

const SIDE_LABELS: Record<Side, string> = {
  outline: "Outline",
  catalog: "Catalog",
  secrets: "Secrets",
  scratch: "Scratch",
  workspace: "Workspace",
  history: "History",
};

/** The compute choice for serverless, in place of a cluster ID. */
const SERVERLESS = "serverless";

/** Where cells run: a cluster, or serverless. */
interface Compute {
  id: string;
  name: string;
}

type Ask =
  | { kind: "start"; cluster: Cluster }
  | { kind: "prod-run"; path: string; ids: string[]; compute: Compute; startsCluster: boolean; scriptCode?: string }
  | { kind: "sql-run"; path: string; ids: string[]; statement: string; risk: Risk }
  | { kind: "save"; path: string; name: string; format: "notebook" | "script" }
  | { kind: "convert-local"; path: string; name: string; isNotebook: boolean }
  | { kind: "conflict"; path: string; missing: boolean }
  | { kind: "revert"; path: string }
  | { kind: "delete"; paths: string[] }
  | { kind: "quick-secret"; catalog: string; schema: string }
  | null;

const SAVE_DELAY_MS = 700;
const CLUSTER_REFRESH_MS = 30_000;
const CLUSTER_REFRESH_BUSY_MS = 8_000;
const isMac = navigator.userAgent.includes("Mac");
const RUN_KEYS = isMac ? "⌘ Return" : "Ctrl+Enter";
const SAVE_KEYS = isMac ? "⌘S" : "Ctrl+S";
const GENIE_KEYS = isMac ? "⌘I" : "Ctrl+I";

const ACCESS_MODES: Record<string, string> = {
  USER_ISOLATION: "Standard (shared)",
  DATA_SECURITY_MODE_STANDARD: "Standard (shared)",
  SINGLE_USER: "Dedicated",
  DATA_SECURITY_MODE_DEDICATED: "Dedicated",
  NONE: "No isolation shared",
  LEGACY_TABLE_ACL: "Table ACL (legacy)",
  LEGACY_PASSTHROUGH: "Passthrough (legacy)",
  LEGACY_SINGLE_USER: "Single user (legacy)",
  LEGACY_SINGLE_USER_STANDARD: "Single user (legacy)",
  DATA_SECURITY_MODE_AUTO: "Auto",
};

function accessLabel(mode: string): string {
  return ACCESS_MODES[mode] ?? (mode ? stateLabel(mode) : "Unknown access mode");
}

/** "15.4.x-scala2.12" → "DBR 15.4". */
function runtimeLabel(v: string): string {
  const m = /^(\d+\.\d+)/.exec(v);
  return m ? `DBR ${m[1]}${/-ml-/.test(v) ? " ML" : ""}` : v;
}

function suggestedName(fileName: string): string {
  const base = fileName.replace(/\.py$/i, "");
  return /^Untitled-\d+$/.test(base) ? "" : base;
}

/** A copy of a record without one key. */
function without<T>(rec: Record<string, T>, key: string): Record<string, T> {
  if (!(key in rec)) return rec;
  const next = { ...rec };
  delete next[key];
  return next;
}

function failedRun(msg: string): CellRun {
  return {
    output: {
      status: "failed",
      kind: "none",
      text: "",
      columns: [],
      rows: [],
      truncated: false,
      images: [],
      imageNotes: [],
      error: msg,
      detail: "",
      durationMs: 0,
    },
    started: false,
    lost: false,
  };
}

export function NotebookView(props: {
  workspace: Workspace;
  visible: boolean;
  authEpoch?: number;
  includeVolumes?: boolean;
  includeSecrets?: boolean;
  openRequest?: Completion | null;
  sourceRequest?: { id: string; path: string } | null;
  onOpenVolume?: (path: string) => void;
  onGraduateFile?: (req: { path: string; name: string; kind: "sql" | "notebook" | "python" }) => void;
}) {
  const ws = props.workspace;
  const profile = ws.profile.name;
  const sec = effectiveSecurity(ws.meta);
  const genieDisabled = sec.genieMode === "disabled";

  const [loaded, setLoaded] = useState(false);
  const [dir, setDir] = useState("");
  const [hasTrash, setHasTrash] = useState(false);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState("");
  /** Cell runs by cell id. */
  const [runs, setRuns] = useState<Record<string, CellRunState>>({});
  /** The cluster each notebook's live session runs on, by notebook path. */
  const [sessions, setSessions] = useState<Record<string, string>>({});
  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [clusterId, setClusterId] = useState("");
  const [clusterError, setClusterError] = useState("");
  const [side, setSide] = useState<Side>("catalog");
  const [sideWidth, setSideWidth] = useState(264);
  const [sideResizing, setSideResizing] = useState(false);
  const sideRef = useRef<HTMLElement>(null);
  const [files, setFiles] = useState<NotebookFile[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [allTags, setAllTags] = useState<string[]>([]);
  const [kindFilter, setKindFilter] = useState<"all" | "notebook" | "script">("all");
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [ask, setAsk] = useState<Ask>(null);
  const [notice, setNotice] = useState("");
  const [externalChange, setExternalChange] = useState<{ path: string; content: string; hash: string } | null>(null);
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const [pushing, setPushing] = useState<string[]>([]);
  const [wsKey, setWsKey] = useState(0);
  /** The cell that last had focus, by notebook path. */
  const [focused, setFocused] = useState<Record<string, string>>({});
  /** Markdown cells being edited rather than shown rendered. */
  const [editingMd, setEditingMd] = useState<Set<string>>(new Set());
  const [genieOpen, setGenieOpen] = useState(false);
  const [genieWidth, setGenieWidth] = useState(390);
  const [scriptHasSelection, setScriptHasSelection] = useState(false);
  const [genieQueue, setGenieQueue] = useState<{ id: string; prompt: string; mode?: GenieMode } | null>(null);

  const scriptEditor = useRef<ScriptEditorHandle>(null);

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const runsRef = useRef(runs);
  runsRef.current = runs;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const editors = useRef(new Map<string, CellEditorHandle>());
  const editorRefCallbacks = useRef(new Map<string, (h: CellEditorHandle | null) => void>());
  const getEditorRef = useCallback((cellId: string) => {
    let cb = editorRefCallbacks.current.get(cellId);
    if (!cb) {
      cb = (h: CellEditorHandle | null) => {
        if (h) {
          editors.current.set(cellId, h);
          if (pendingFocus.current?.id === cellId) pendingFocus.current = null;
        } else {
          editors.current.delete(cellId);
        }
      };
      editorRefCallbacks.current.set(cellId, cb);
    }
    return cb;
  }, []);
  const completionScope = useMemo(
    () => ({ workspace: ws, authEpoch: props.authEpoch }),
    [ws, props.authEpoch],
  );
  /** Notebooks confirmed to run on a production cluster: "path\ncluster". */
  const prodOk = useRef(new Set<string>());
  /** Bumped per notebook by Stop, which ends every run chain started before it. */
  const stops = useRef(new Map<string, number>());

  const activeTab = tabs.find((t) => t.path === active);
  const cluster = clusters.find((c) => c.id === clusterId);
  const serverless = clusterId === SERVERLESS;
  const compute: Compute | undefined = serverless ? { id: SERVERLESS, name: "Serverless" } : cluster;
  const sessionCluster = active ? sessions[active] : undefined;

  // ---------- Loading ----------

  const loadClusters = useCallback(async () => {
    try {
      const list = (await NotebookService.ListClusters(profile)) ?? [];
      setClusters(list);
      setClusterError("");
      return list;
    } catch (e) {
      setClusterError(errorText(e));
      return [];
    }
  }, [profile]);

  const loadHistory = useCallback(() => {
    NotebookService.NotebookHistory(profile)
      .then((h) => setHistory(h ?? []))
      .catch(() => {});
  }, [profile]);

  const loadTags = useCallback(() => {
    NotebookService.AllNotebookTags(profile)
      .then((t) => setAllTags(t ?? []))
      .catch(() => {});
  }, [profile]);

  const loadFiles = useCallback(
    (q = searchQuery, tags = selectedTags) => {
      NotebookService.SearchNotebooks(profile, q, tags)
        .then((f) => setFiles(f ?? []))
        .catch(() => {});
    },
    [profile, searchQuery, selectedTags],
  );

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const st = await NotebookService.State(profile);
        if (!live) return;
        let open = (st.tabs ?? []).map(toTab);
        if (open.length === 0) {
          const t = await NotebookService.NewNotebook(profile);
          if (!live) return;
          open = [toTab(t)];
        }
        setDir(st.dir);
        setHasTrash(st.trash);
        setTabs(open);
        setSessions((st.sessions ?? {}) as Record<string, string>);
        setActive(open.some((t) => t.path === st.activeTab) ? st.activeTab : open[0].path);
        const list = await loadClusters();
        if (!live) return;
        const saved = st.clusterId === SERVERLESS ? SERVERLESS : list.find((c) => c.id === st.clusterId)?.id;
        const runningCluster = list.find((c) => c.state === "RUNNING" || c.state === "RESIZING")?.id;
        setClusterId(saved ?? runningCluster ?? SERVERLESS);
      } catch (e) {
        if (live) setNotice(errorText(e));
      } finally {
        if (live) setLoaded(true);
      }
    })();
    loadHistory();
    loadTags();
    return () => {
      live = false;
    };
  }, [profile, loadClusters, loadHistory, loadTags]);

  // Refresh cluster states, faster while one is starting.
  const busy = clusters.some((c) => ["PENDING", "RESTARTING", "TERMINATING", "RESIZING"].includes(c.state));
  useEffect(() => {
    if (!props.visible) return;
    const t = setInterval(loadClusters, busy ? CLUSTER_REFRESH_BUSY_MS : CLUSTER_REFRESH_MS);
    return () => clearInterval(t);
  }, [props.visible, busy, loadClusters]);

  useEffect(() => {
    const off = Events.On("notebook-cell-progress", (ev: { data: unknown }) => {
      const p = ev.data as { runId?: string; status?: string; refreshClusters?: boolean } | undefined;
      if (!p?.runId || !p.status) return;
      setRuns((rs) => {
        const entry = Object.entries(rs).find(([, r]) => r.runId === p.runId && r.phase === "running");
        if (!entry) return rs;
        const [id, r] = entry;
        if (r.status === p.status) return rs;
        return { ...rs, [id]: { ...r, status: p.status } };
      });
      if (p.refreshClusters) loadClusters();
    });
    return () => off();
  }, [loadClusters]);

  const tabPaths = tabs.map((t) => t.path).join("\n");
  useEffect(() => {
    if (!loaded) return;
    NotebookService.SaveState(profile, clusterId, tabPaths ? tabPaths.split("\n") : [], active).catch(() => {});
  }, [loaded, profile, clusterId, tabPaths, active]);

  useEffect(() => {
    if (side !== "scratch") return;
    const t = setTimeout(() => {
      loadFiles(searchQuery, selectedTags);
      loadTags();
    }, searchQuery ? 120 : 0);
    return () => clearTimeout(t);
  }, [side, tabPaths, searchQuery, selectedTags, loadFiles, loadTags]);

  // Detect external edits on disk when the window regains focus.
  useEffect(() => {
    if (!props.visible || !active) return;
    const check = async () => {
      const tab = tabsRef.current.find((t) => t.path === active);
      if (!tab || !tab.hash || tab.remote) return;
      try {
        const st = await NotebookService.CheckNotebookChanged(tab.path, tab.hash);
        if (!st.changed || st.missing) return;
        const latest = tabsRef.current.find((t) => t.path === tab.path);
        if (!latest) return;
        const nextContent = st.content ?? "";
        const nextHash = st.hash ?? "";
        if (!latest.dirty) {
          const nextFmt: "notebook" | "script" = isNotebookSource(nextContent) ? "notebook" : "script";
          if (nextFmt === "script") scriptEditor.current?.replace(latest.path, nextContent);
          setTabs((ts) =>
            ts.map((t) =>
              t.path === latest.path
                ? {
                    ...t,
                    format: nextFmt,
                    cells: nextFmt === "notebook" ? parseNotebook(nextContent) : [newCell(nextContent)],
                    scriptContent: nextFmt === "script" ? nextContent : "",
                    saved: nextContent,
                    hash: nextHash,
                    dirty: false,
                  }
                : t,
            ),
          );
          setNotice(`Reloaded ${latest.name} after an external change on disk.`);
        } else {
          setExternalChange({ path: latest.path, content: nextContent, hash: nextHash });
        }
      } catch {
        // Ignore transient stat/read errors on focus.
      }
    };
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [props.visible, active]);

  // ---------- Saving ----------

  const saveNow = useCallback(async (path: string) => {
    const timer = timers.current.get(path);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(path);
    }
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab || !tab.dirty) return;
    const content = serializeTab(tab);
    try {
      await NotebookService.WriteNotebook(path, content);
      const st = await NotebookService.CheckNotebookChanged(path, "").catch(() => null);
      const nextHash = st?.hash ?? tab.hash;
      setTabs((ts) =>
        ts.map((t) =>
          t.path === path && serializeTab(t) === content ? { ...t, saved: content, hash: nextHash, dirty: false } : t,
        ),
      );
    } catch (e) {
      setNotice(`Could not save ${tab.name}: ${errorText(e)}`);
    }
  }, []);

  const scheduleSave = useCallback(
    (path: string) => {
      const old = timers.current.get(path);
      if (old) clearTimeout(old);
      timers.current.set(
        path,
        setTimeout(() => saveNow(path), SAVE_DELAY_MS),
      );
    },
    [saveNow],
  );

  /** Changes a notebook's cells and saves them shortly after. */
  const updateCells = useCallback(
    (path: string, fn: (cells: Cell[]) => Cell[]) => {
      setTabs((ts) =>
        ts.map((t) => {
          if (t.path !== path) return t;
          const cells = fn(t.cells);
          // Avoid serializing the entire notebook on every keystroke once the
          // tab is already marked dirty (and remote unsaved if applicable).
          const alreadyDirty = t.dirty && (!t.remote || t.remote.unsaved);
          const changed = alreadyDirty ? true : serializeNotebook(cells) !== t.saved;
          return {
            ...t,
            cells,
            dirty: changed || t.dirty,
            remote: t.remote && changed ? (t.remote.unsaved ? t.remote : { ...t.remote, unsaved: true }) : t.remote,
          };
        }),
      );
      scheduleSave(path);
    },
    [scheduleSave],
  );

  /** Changes a plain Python script's source and saves it shortly after. */
  const updateScript = useCallback(
    (path: string, text: string) => {
      setTabs((ts) =>
        ts.map((t) => {
          if (t.path !== path) return t;
          const changed = text !== t.saved;
          return {
            ...t,
            scriptContent: text,
            dirty: changed || t.dirty,
            remote: t.remote && changed ? { ...t.remote, unsaved: true } : t.remote,
          };
        }),
      );
      scheduleSave(path);
    },
    [scheduleSave],
  );

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of tabsRef.current) {
        if (t.dirty) NotebookService.WriteNotebook(t.path, serializeTab(t)).catch(() => {});
      }
      pending.forEach(clearTimeout);
      pending.clear();
    };
  }, []);

  // ---------- Tabs ----------

  const addTab = (t: Tab) => {
    setTabs((ts) => (ts.some((x) => x.path === t.path) ? ts : [...ts, t]));
    setActive(t.path);
  };

  const openPath = useCallback(
    async (path: string) => {
      if (tabsRef.current.some((t) => t.path === path)) {
        setActive(path);
        return;
      }
      try {
        addTab(toTab(await NotebookService.OpenNotebookWithLink(profile, path)));
      } catch (e) {
        setNotice(errorText(e));
      }
    },
    [profile],
  );

  useEffect(() => {
    if (loaded && props.openRequest) openPath(props.openRequest.path);
  }, [loaded, props.openRequest, openPath]);

  const newTab = async () => {
    try {
      addTab(toTab(await NotebookService.NewNotebook(profile)));
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const newScriptTab = async () => {
    try {
      addTab(toTab(await NotebookService.NewScript(profile)));
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const openNewScriptWithCode = useCallback(
    async (code: string) => {
      try {
        const t = await NotebookService.NewScript(profile);
        await NotebookService.WriteNotebook(t.file.path, code);
        addTab(toTab(await NotebookService.OpenNotebookWithLink(profile, t.file.path)));
      } catch (e) {
        setNotice(errorText(e));
      }
    },
    [profile],
  );

  const toggleTabFormat = async (path: string) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab) return;
    await saveNow(path);
    const latest = tabsRef.current.find((t) => t.path === path);
    if (!latest) return;
    if (latest.format === "script") {
      const cells = parseNotebook(latest.scriptContent);
      const nextSrc = serializeNotebook(cells);
      try {
        await NotebookService.WriteNotebook(path, nextSrc);
        const st = await NotebookService.CheckNotebookChanged(path, "").catch(() => null);
        setTabs((ts) =>
          ts.map((t) =>
            t.path === path
              ? {
                  ...t,
                  format: "notebook",
                  cells,
                  saved: nextSrc,
                  hash: st?.hash ?? t.hash,
                  dirty: false,
                  remote: t.remote && { ...t.remote, unsaved: true },
                }
              : t,
          ),
        );
        if (side === "scratch") loadFiles();
        setNotice(`Converted ${latest.name} to Databricks notebook format.`);
      } catch (e) {
        setNotice(errorText(e));
      }
    } else {
      const nextSrc = notebookToScript(latest.cells);
      try {
        await NotebookService.WriteNotebook(path, nextSrc);
        const st = await NotebookService.CheckNotebookChanged(path, "").catch(() => null);
        scriptEditor.current?.replace(path, nextSrc);
        setTabs((ts) =>
          ts.map((t) =>
            t.path === path
              ? {
                  ...t,
                  format: "script",
                  scriptContent: nextSrc,
                  saved: nextSrc,
                  hash: st?.hash ?? t.hash,
                  dirty: false,
                  remote: t.remote && { ...t.remote, unsaved: true },
                }
              : t,
          ),
        );
        if (side === "scratch") loadFiles();
        setNotice(`Converted ${latest.name} to a plain Python script.`);
      } catch (e) {
        setNotice(errorText(e));
      }
    }
  };

  const pickFile = async () => {
    try {
      const path = await NotebookService.PickNotebook();
      if (path) await openPath(path);
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  /** Stops a notebook's running and queued cells (or a running script). */
  const stopNotebook = (path: string) => {
    stops.current.set(path, (stops.current.get(path) ?? 0) + 1);
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab) return;
    const ids = new Set(tab.cells.map((c) => c.id));
    ids.add(scriptRunKey(path));
    for (const [id, r] of Object.entries(runsRef.current)) {
      if (ids.has(id) && r.phase !== "done") NotebookService.CancelCell(r.runId).catch(() => {});
    }
  };

  const closeTab = async (path: string) => {
    await saveNow(path);
    const list = tabsRef.current;
    const closing = list.find((t) => t.path === path);
    if (closing?.remote?.unsaved) {
      setNotice(
        `${closing.name} has edits that are not saved to the workspace. They are kept on this computer and come back when you open it again.`,
      );
    }
    if (closing?.remote) {
      setWsKey((n) => n + 1);
    } else if (closing) {
      const empty =
        closing.format === "script"
          ? !closing.scriptContent.trim()
          : closing.cells.every((c) => !c.source.trim());
      if (empty) {
        const pruned = await NotebookService.PruneEmptyUntitled(profile, path).catch(() => false);
        if (pruned && side === "scratch") loadFiles();
      }
    }
    // Closing a notebook ends its Python session, as detaching does in Databricks.
    stopNotebook(path);
    NotebookService.EndSession(profile, path).catch(() => {});
    setSessions((s) => without(s, path));
    scriptEditor.current?.forget(path);
    if (externalChange?.path === path) setExternalChange(null);
    const idx = list.findIndex((t) => t.path === path);
    const rest = list.filter((t) => t.path !== path);
    setTabs(rest);
    if (active === path) setActive((rest[idx] ?? rest[idx - 1])?.path ?? "");
  };

  const movePath = (oldPath: string, newPath: string) => {
    scriptEditor.current?.rename(oldPath, newPath);
    setRuns((rs) => {
      const oldKey = scriptRunKey(oldPath);
      const newKey = scriptRunKey(newPath);
      if (!rs[oldKey] || oldKey === newKey) return rs;
      const { [oldKey]: moved, ...others } = rs;
      return { ...others, [newKey]: moved };
    });
    setSessions((s) => {
      if (!s[oldPath] || oldPath === newPath) return s;
      const { [oldPath]: moved, ...others } = s;
      return { ...others, [newPath]: moved };
    });
    setFocused((f) => {
      if (!f[oldPath]) return f;
      const { [oldPath]: moved, ...others } = f;
      return { ...others, [newPath]: moved };
    });
    const ok = [...prodOk.current].filter((k) => k.startsWith(oldPath + "\n"));
    ok.forEach((k) => prodOk.current.add(newPath + k.slice(oldPath.length)));
    setActive((a) => (a === oldPath ? newPath : a));
  };

  const renameFile = async (path: string, newName: string) => {
    await saveNow(path);
    try {
      const f = await NotebookService.RenameNotebook(profile, path, newName);
      setTabs((ts) => ts.map((t) => (t.path === path ? { ...t, path: f.path, name: f.name, tags: f.tags ?? t.tags } : t)));
      movePath(path, f.path);
      if (side === "scratch") loadFiles();
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const commitRename = async () => {
    if (!renaming) return;
    const { path, value } = renaming;
    setRenaming(null);
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab || !value.trim() || value.trim() === tab.name) return;
    await renameFile(path, value);
  };

  const updateTags = async (path: string, nextTags: string[]) => {
    try {
      const saved = (await NotebookService.SetNotebookTags(profile, path, nextTags)) ?? [];
      setTabs((ts) => ts.map((t) => (t.path === path ? { ...t, tags: saved } : t)));
      loadTags();
      if (side === "scratch") loadFiles();
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const deleteFiles = async (paths: string[]) => {
    for (const p of paths) {
      const timer = timers.current.get(p);
      if (timer) clearTimeout(timer);
      timers.current.delete(p);
      stopNotebook(p);
    }
    try {
      const res = await NotebookService.DeleteNotebooks(profile, paths);
      const gone = new Set(res.deleted ?? []);
      if (gone.size > 0) {
        const list = tabsRef.current;
        const rest = list.filter((t) => !gone.has(t.path));
        tabsRef.current = rest;
        setTabs(rest);
        setSessions((s) => Object.fromEntries(Object.entries(s).filter(([k]) => !gone.has(k))));
        if (gone.has(active)) {
          const idx = list.findIndex((t) => t.path === active);
          const next =
            list.slice(idx + 1).find((t) => !gone.has(t.path)) ??
            [...list.slice(0, idx)].reverse().find((t) => !gone.has(t.path));
          setActive(next?.path ?? "");
        }
      }
      const errors = res.errors ?? [];
      setNotice(
        errors.length
          ? `Could not delete ${errors.length === 1 ? "a notebook" : `${errors.length} notebooks`}: ${errors.join("; ")}`
          : "",
      );
    } catch (e) {
      setNotice(errorText(e));
    }
    loadFiles();
  };

  // Files dropped on the window: open the .py ones here.
  useEffect(() => {
    if (!props.visible) return;
    const off = Events.On("files-dropped", (ev: { data: unknown }) => {
      const paths = Array.isArray(ev.data) ? (ev.data as string[]) : [];
      const py = paths.filter((p) => typeof p === "string" && p.toLowerCase().endsWith(".py"));
      if (py.length === 0) {
        if (paths.length) setNotice("Only .py notebooks can be opened here.");
        return;
      }
      py.forEach((p) => openPath(p));
    });
    return () => off();
  }, [props.visible, openPath]);

  // ---------- Workspace notebooks ----------

  const openRemote = async (remotePath: string) => {
    const open = tabsRef.current.find((t) => t.remote?.path === remotePath);
    if (open) {
      setActive(open.path);
      return;
    }
    try {
      const t = toTab(await NotebookService.OpenNotebookFromWorkspace(profile, remotePath));
      addTab(t);
      setNotice(t.remote?.unsaved ? `${t.name} has edits from earlier that are not saved to the workspace.` : "");
      setWsKey((n) => n + 1);
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const lastSourceRequest = useRef("");
  useEffect(() => {
    const source = props.sourceRequest;
    if (!loaded || !props.visible || !source || lastSourceRequest.current === source.id) return;
    lastSourceRequest.current = source.id;
    void openRemote(source.path);
  }, [loaded, props.visible, props.sourceRequest]);

  const setRemote = (path: string, remote: RemoteFile) =>
    setTabs((ts) => ts.map((t) => (t.path === path ? { ...t, remote } : t)));

  const saveToWorkspace = async (path: string, force = false) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab || pushing.includes(path)) return;
    await saveNow(path);
    if (!tab.remote) {
      setAsk({ kind: "save", path, name: suggestedName(tab.name), format: tab.format });
      return;
    }
    const before = tabsRef.current.find((t) => t.path === path);
    const content = before ? serializeTab(before) : "";
    setPushing((p) => [...p, path]);
    try {
      const res = await NotebookService.PushNotebook(profile, path, force);
      if (res.status === "saved" && res.remote) {
        const latest = tabsRef.current.find((t) => t.path === path);
        setRemote(path, { ...res.remote, unsaved: !!latest && serializeTab(latest) !== content });
        setNotice("");
        setWsKey((n) => n + 1);
      } else {
        setAsk({ kind: "conflict", path, missing: res.status === "missing" });
      }
    } catch (e) {
      setNotice(`Could not save ${tab.name} to the workspace: ${errorText(e)}`);
    } finally {
      setPushing((p) => p.filter((x) => x !== path));
    }
  };

  const loadRemote = async (path: string) => {
    const timer = timers.current.get(path);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(path);
    }
    try {
      const t = toTab(await NotebookService.ReloadNotebookFromWorkspace(profile, path));
      if (t.format === "script") scriptEditor.current?.replace(path, t.scriptContent);
      // New cells get new ids, so their editors start fresh.
      setTabs((ts) => ts.map((x) => (x.path === path ? { ...t, path, name: x.name } : x)));
      setNotice("");
      setWsKey((n) => n + 1);
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const saveRef = useRef(saveToWorkspace);
  saveRef.current = saveToWorkspace;
  useEffect(() => {
    if (!props.visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F2" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (document.querySelector("dialog[open]") || !active) return;
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        const tab = tabsRef.current.find((t) => t.path === active);
        if (tab && !tab.remote) {
          e.preventDefault();
          setRenaming({ path: tab.path, value: tab.name });
        }
        return;
      }
      if (!(isMac ? e.metaKey : e.ctrlKey) || e.altKey || e.shiftKey) return;
      const k = e.key.toLowerCase();
      if (k === "s") {
        e.preventDefault();
        if (document.querySelector("dialog[open]") || !active) return;
        saveRef.current(active);
      } else if (k === "i") {
        if (genieDisabled) return;
        e.preventDefault();
        if (document.querySelector("dialog[open]")) return;
        setGenieOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.visible, active, genieDisabled]);

  // ---------- Cells ----------

  /** A cell whose editor should take focus when it appears. */
  const pendingFocus = useRef<{ id: string; where: "start" | "end" } | null>(null);

  const focusCell = (id: string, where: "start" | "end" = "end") => {
    const ed = editors.current.get(id);
    if (ed) ed.focus(where);
    else pendingFocus.current = { id, where };
  };

  const addCell = (path: string, index: number, source = "") => {
    const cell = newCell(source);
    updateCells(path, (cells) => [...cells.slice(0, index), cell, ...cells.slice(index)]);
    if (languageOf(source) === "markdown") setEditingMd((s) => new Set(s).add(cell.id));
    focusCell(cell.id);
    return cell;
  };

  const deleteCell = (path: string, id: string) => {
    updateCells(path, (cells) => {
      const rest = cells.filter((c) => c.id !== id);
      return rest.length ? rest : [newCell()];
    });
  };

  const moveCell = (path: string, id: string, by: -1 | 1) => {
    updateCells(path, (cells) => {
      const i = cells.findIndex((c) => c.id === id);
      const j = i + by;
      if (i < 0 || j < 0 || j >= cells.length) return cells;
      const next = cells.slice();
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  };

  const setCellSource = useCallback(
    (path: string, id: string, source: string) =>
      updateCells(path, (cells) => cells.map((c) => (c.id === id ? { ...c, source } : c))),
    [updateCells],
  );

  // ---------- Running ----------

  const setRun = (id: string, r: CellRunState | undefined) =>
    setRuns((rs) => {
      return r ? { ...rs, [id]: r } : without(rs, id);
    });

  /** Runs cells one after another; an error or cancel stops the rest. */
  const execute = async (path: string, ids: string[]) => {
    const target = compute;
    if (!target) return;
    const epoch = stops.current.get(path) ?? 0;
    await saveNow(path);

    // Show which cells are waiting.
    const runIds = new Map(ids.map((id) => [id, crypto.randomUUID()]));
    setRuns((rs) => {
      const next = { ...rs };
      for (const id of ids) {
        next[id] = { runId: runIds.get(id)!, phase: "queued", startedAt: Date.now(), clusterName: target.name };
      }
      return next;
    });

    let stopped = false;
    let attempted = false;
    let completionStatus = "finished";
    for (const id of ids) {
      const runId = runIds.get(id)!;
      if (stopped || (stops.current.get(path) ?? 0) !== epoch) {
        setRuns((rs) => (rs[id]?.runId === runId ? without(rs, id) : rs));
        continue;
      }
      const cell = tabsRef.current.find((t) => t.path === path)?.cells.find((c) => c.id === id);
      const plan = cell ? planCell(cell.source) : { kind: "empty" as const };
      if (plan.kind === "markdown" || plan.kind === "empty") {
        setRun(id, undefined);
        if (plan.kind === "markdown") setEditingMd((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : s));
        continue;
      }
      if (plan.kind === "pip") {
        attempted = true;
        let result: CellRun;
        if (target.id !== SERVERLESS) {
          result = failedRun(
            "%pip runs only with serverless compute here, where it installs into this computer's Python environment. On a cluster, install the library on the cluster instead.",
          );
        } else {
          setRun(id, { runId, phase: "running", startedAt: Date.now(), clusterName: "Serverless" });
          try {
            result = await NotebookService.PipInstall(plan.args, runId);
          } catch (e) {
            result = failedRun(errorText(e));
          }
        }
        setRuns((rs) =>
          rs[id]?.runId === runId ? { ...rs, [id]: { ...rs[id], phase: "done", clusterName: "", status: undefined, result } } : rs,
        );
        if (result.output.status !== "finished") { stopped = true; completionStatus = result.output.status; }
        continue;
      }
      if (plan.kind === "unsupported") {
        attempted = true;
        completionStatus = "failed";
        setRun(id, { runId, phase: "done", startedAt: Date.now(), clusterName: "", result: failedRun(`${plan.magic}: ${plan.reason}`) });
        stopped = true;
        continue;
      }
      setRun(id, { runId, phase: "running", startedAt: Date.now(), clusterName: target.name });
      attempted = true;
      let result: CellRun;
      try {
        result = await NotebookService.RunCell(profile, target.id, path, plan.code, runId);
      } catch (e) {
        result = failedRun(errorText(e));
      }
      // The notebook may have been renamed or saved elsewhere while it ran.
      const now = tabsRef.current.find((t) => t.cells.some((c) => c.id === id))?.path ?? path;
      const status = result.output.status;
      if (status !== "failed" && (status !== "cancelled" || result.started)) {
        setSessions((s) => ({ ...s, [now]: target.id }));
      }
      if (target.id !== SERVERLESS) loadClusters();
      if (result.lost) {
        setNotice(
          target.id === SERVERLESS
            ? "The Python session had stopped. A new session started; variables from earlier cells are gone."
            : `The Python session on ${target.name} had ended, probably because the cluster restarted. A new session started; variables from earlier cells are gone.`,
        );
      }
      setRuns((rs) => (rs[id]?.runId === runId ? { ...rs, [id]: { ...rs[id], phase: "done", status: undefined, result } } : rs));
      loadHistory();
      if (status !== "finished") { stopped = true; completionStatus = status; }
    }
    const tab = tabsRef.current.find((t) => t.cells.some((c) => ids.includes(c.id)));
    if (attempted && tab && (stops.current.get(path) ?? 0) === epoch) {
      DesktopService.NotifyCompletion({
        id: runIds.get(ids[0])!, kind: "notebooks", profile, path: tab.path, name: tab.name, status: completionStatus,
      }).catch(() => {});
    }
  };

  /** Runs a plain Python script (or its active selection) on the chosen compute. */
  const executeScript = async (path: string, code: string) => {
    const target = compute;
    if (!target || !code.trim()) return;
    await saveNow(path);
    const key = scriptRunKey(path);
    const runId = crypto.randomUUID();
    setRun(key, { runId, phase: "running", startedAt: Date.now(), clusterName: target.name });
    let result: CellRun;
    try {
      result = await NotebookService.RunCell(profile, target.id, path, code, runId);
    } catch (e) {
      result = failedRun(errorText(e));
    }
    const currentKey = Object.keys(runsRef.current).find((k) => runsRef.current[k].runId === runId) ?? key;
    const nowPath = currentKey.startsWith("script:") ? currentKey.slice("script:".length) : path;
    const status = result.output.status;
    if (status !== "failed" && (status !== "cancelled" || result.started)) {
      setSessions((s) => ({ ...s, [nowPath]: target.id }));
    }
    if (target.id !== SERVERLESS) loadClusters();
    if (result.lost) {
      setNotice(
        target.id === SERVERLESS
          ? "The Python session had stopped. A new session started; variables from earlier runs are gone."
          : `The Python session on ${target.name} had ended, probably because the cluster restarted. A new session started; variables from earlier runs are gone.`,
      );
    }
    setRuns((rs) =>
      rs[currentKey]?.runId === runId
        ? { ...rs, [currentKey]: { ...rs[currentKey], phase: "done", status: undefined, result } }
        : rs,
    );
    loadHistory();
    const tab = tabsRef.current.find((t) => t.path === nowPath);
    if (tab) {
      DesktopService.NotifyCompletion({
        id: runId,
        kind: "notebooks",
        profile,
        path: tab.path,
        name: tab.name,
        status,
      }).catch(() => {});
    }
  };

  const runScript = (path: string) => {
    if (!compute) {
      setNotice("Choose a cluster or serverless first.");
      return;
    }
    const key = scriptRunKey(path);
    if (runsRef.current[key] && runsRef.current[key].phase !== "done") return;
    const code = scriptEditor.current?.runTarget() ?? tabsRef.current.find((t) => t.path === path)?.scriptContent.trim() ?? "";
    if (!code) {
      setNotice("There is no Python code to run.");
      return;
    }
    setNotice("");
    const startsCluster = !serverless && !!cluster && (cluster.state === "TERMINATED" || cluster.state === "ERROR");
    if (
      (startsCluster && sec.confirmComputeStart) ||
      (sec.isStrictOrProd && sessionsRef.current[path] !== compute.id && !prodOk.current.has(`${path}\n${compute.id}`))
    ) {
      setAsk({ kind: "prod-run", path, ids: [], compute, startsCluster, scriptCode: code });
      return;
    }
    executeScript(path, code);
  };

  /** Checks a run against production and destructive-SQL rules, then runs it. */
  const requestRun = (path: string, ids: string[]) => {
    if (!compute) {
      setNotice("Choose a cluster or serverless first.");
      return;
    }
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab) return;
    if (ids.some((id) => runsRef.current[id] && runsRef.current[id].phase !== "done")) return;
    setNotice("");
    const startsCluster = !serverless && !!cluster && (cluster.state === "TERMINATED" || cluster.state === "ERROR");
    if (
      (startsCluster && sec.confirmComputeStart) ||
      (sec.isStrictOrProd && sessionsRef.current[path] !== compute.id && !prodOk.current.has(`${path}\n${compute.id}`))
    ) {
      setAsk({ kind: "prod-run", path, ids, compute, startsCluster });
      return;
    }
    checkSql(path, ids);
  };

  const checkSql = (path: string, ids: string[]) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab) return;
    let worst: { statement: string; risk: Risk } | null = null;
    for (const id of ids) {
      const cell = tab.cells.find((c) => c.id === id);
      const plan = cell ? planCell(cell.source) : null;
      if (plan?.kind !== "sql") continue;
      for (const s of plan.statements) {
        const risk = classify(s);
        if (isSqlBlocked(risk, sec)) {
          setNotice("This workspace is in read-only mode. Write and destructive %sql statements are blocked.");
          return;
        }
        if (needsSqlConfirm(risk, sec) && (!worst || risk === "destructive")) worst = { statement: s, risk };
      }
    }
    if (worst) setAsk({ kind: "sql-run", path, ids, ...worst });
    else execute(path, ids);
  };

  const runCell = (path: string, id: string) => requestRun(path, [id]);

  const runAdvance = (path: string, id: string) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab) return;
    const i = tab.cells.findIndex((c) => c.id === id);
    runCell(path, id);
    moveOn(path, i);
  };

  /**
   * Moves the cursor to the first cell after index i that has an editor,
   * skipping rendered Markdown, or adds a cell at the end.
   */
  const moveOn = (path: string, i: number) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab) return;
    const next = tab.cells.slice(i + 1).find((c) => languageOf(c.source) !== "markdown" || editingMd.has(c.id));
    if (next) focusCell(next.id, "start");
    else addCell(path, tab.cells.length);
  };

  const runAll = (path: string) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (tab) requestRun(path, tab.cells.map((c) => c.id));
  };

  const runFrom = (path: string, id: string) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab) return;
    const i = tab.cells.findIndex((c) => c.id === id);
    requestRun(path, tab.cells.slice(i).map((c) => c.id));
  };

  const resetSession = async (path: string) => {
    stopNotebook(path);
    try {
      await NotebookService.EndSession(profile, path);
      setSessions((s) => without(s, path));
      setNotice("The Python session ended. The next cell you run starts a new one.");
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  const clearOutputs = (path: string) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab) return;
    const ids = new Set(tab.cells.map((c) => c.id));
    ids.add(scriptRunKey(path));
    setRuns((rs) => Object.fromEntries(Object.entries(rs).filter(([k, r]) => !ids.has(k) || r.phase !== "done")));
  };

  const startCluster = async (c: Cluster) => {
    try {
      await NotebookService.StartCluster(profile, c.id);
      setNotice(`${c.name} is starting. That usually takes a few minutes.`);
    } catch (e) {
      setNotice(errorText(e));
    }
    await loadClusters();
  };

  const scriptRun = activeTab && activeTab.format === "script" ? runs[scriptRunKey(activeTab.path)] : undefined;
  const anyRunning =
    !!activeTab &&
    (activeTab.format === "script"
      ? !!scriptRun && scriptRun.phase !== "done"
      : activeTab.cells.some((c) => runs[c.id] && runs[c.id].phase !== "done"));
  const canStart = cluster && (cluster.state === "TERMINATED" || cluster.state === "ERROR");
  const clusterReady = cluster && (cluster.state === "RUNNING" || cluster.state === "RESIZING");
  const sessionName =
    sessionCluster === SERVERLESS
      ? "serverless"
      : sessionCluster
        ? (clusters.find((c) => c.id === sessionCluster)?.name ?? "another cluster")
        : "";

  const focusedId = activeTab ? focused[activeTab.path] : undefined;
  const focusedIndex = activeTab
    ? Math.max(0, activeTab.cells.findIndex((c) => c.id === focusedId))
    : 0;
  const focusedCell = activeTab?.cells[focusedIndex];
  const focusedLang = focusedCell ? languageOf(focusedCell.source) : "python";
  const activeCellError = (() => {
    if (!activeTab) return "";
    const check = (id: string) => {
      const out = runs[id]?.result?.output;
      if (out && (out.status === "error" || out.status === "failed")) {
        return out.detail?.trim() || out.error || "";
      }
      return "";
    };
    if (activeTab.format === "script") {
      return check(scriptRunKey(activeTab.path));
    }
    if (focusedCell) {
      const e = check(focusedCell.id);
      if (e) return e;
    }
    for (let i = activeTab.cells.length - 1; i >= 0; i--) {
      const e = check(activeTab.cells[i].id);
      if (e) return e;
    }
    return "";
  })();

  const focusedRef = useRef(focused);
  focusedRef.current = focused;

  const getGenieContext = useCallback(
    async (mode: GenieMode): Promise<GenieRunContext> => {
      const tab = tabsRef.current.find((t) => t.path === active);
      if (tab && mode === "edit") {
        await saveNow(tab.path);
      }
      const latest = tabsRef.current.find((t) => t.path === active);
      const content = latest ? serializeTab(latest) : "";
      if (latest?.format === "script") {
        const out = runsRef.current[scriptRunKey(latest.path)]?.result?.output;
        const errText = out && (out.status === "error" || out.status === "failed") ? out.detail?.trim() || out.error || "" : "";
        return {
          filePath: latest.path,
          fileName: latest.name,
          selection: scriptEditor.current?.selection() ?? "",
          activeContent: content,
          computeName: compute?.name ?? "Serverless",
          cellLanguage: "python",
          lastError: errText,
        };
      }
      const fId = latest ? focusedRef.current[latest.path] : undefined;
      const idx = latest ? Math.max(0, latest.cells.findIndex((c) => c.id === fId)) : -1;
      const cell = latest && idx >= 0 ? latest.cells[idx] : undefined;
      let errText = "";
      if (latest) {
        const readErr = (id: string) => {
          const out = runsRef.current[id]?.result?.output;
          if (out && (out.status === "error" || out.status === "failed")) {
            return out.detail?.trim() || out.error || "";
          }
          return "";
        };
        if (cell) errText = readErr(cell.id);
        if (!errText) {
          for (let i = latest.cells.length - 1; i >= 0; i--) {
            const e = readErr(latest.cells[i].id);
            if (e) {
              errText = e;
              break;
            }
          }
        }
      }
      return {
        filePath: latest?.path ?? "",
        fileName: latest?.name ?? "",
        activeContent: content,
        computeName: compute?.name ?? "Serverless",
        cellIndex: cell ? idx + 1 : 0,
        cellLanguage: cell ? languageOf(cell.source) : "",
        cellSource: cell?.source ?? "",
        lastError: errText,
      };
    },
    [active, saveNow, compute?.name],
  );

  const applyGenieFileUpdate = useCallback((filePath: string, newContent: string) => {
    const timer = timers.current.get(filePath);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(filePath);
    }
    const nextFmt: "notebook" | "script" = isNotebookSource(newContent) ? "notebook" : "script";
    if (nextFmt === "script") scriptEditor.current?.replace(filePath, newContent);
    const parsed = nextFmt === "notebook" ? parseNotebook(newContent) : [newCell(newContent)];
    setTabs((ts) =>
      ts.map((t) =>
        t.path === filePath
          ? {
              ...t,
              format: nextFmt,
              cells: parsed,
              scriptContent: nextFmt === "script" ? newContent : "",
              saved: newContent,
              dirty: false,
              remote: t.remote && { ...t.remote, unsaved: true },
            }
          : t,
      ),
    );
  }, []);

  const undoGenieFileUpdate = useCallback(
    async (filePath: string, previousContent: string) => {
      try {
        await NotebookService.WriteNotebook(filePath, previousContent);
        applyGenieFileUpdate(filePath, previousContent);
      } catch (e) {
        setNotice(`Could not undo Genie change: ${errorText(e)}`);
      }
    },
    [applyGenieFileUpdate],
  );

  const insertGenieCell = (lang: string, code: string) => {
    if (!activeTab) return;
    if (activeTab.format === "script") {
      scriptEditor.current?.insert(code);
      return;
    }
    const src = notebookCellSourceFromBlock(lang, code);
    if (!src) return;
    const afterIdx = focusedCell ? focusedIndex + 1 : activeTab.cells.length;
    addCell(activeTab.path, afterIdx, src);
  };

  const replaceGenieCell = (lang: string, code: string) => {
    if (!activeTab) return;
    if (activeTab.format === "script") {
      scriptEditor.current?.replaceSelectionOrAll(code);
      return;
    }
    const src = notebookCellSourceFromBlock(lang, code);
    if (!src) return;
    const target = focusedCell ?? activeTab.cells[0];
    if (!target) {
      addCell(activeTab.path, 0, src);
      return;
    }
    editors.current.get(target.id)?.replace(src);
    setCellSource(activeTab.path, target.id, src);
  };

  const replaceGenieNotebook = (code: string) => {
    if (!activeTab) return;
    if (activeTab.format === "script") {
      scriptEditor.current?.replace(activeTab.path, code);
      updateScript(activeTab.path, code);
      return;
    }
    const parsed = parseNotebook(code);
    updateCells(activeTab.path, () => parsed);
  };

  const genieBadges: GenieContextBadge[] = [];
  if (activeTab) genieBadges.push({ label: activeTab.name, title: activeTab.path });
  if (compute) genieBadges.push({ label: compute.name });
  if (activeTab?.format === "script") {
    genieBadges.push({ label: "Python script" });
    if (scriptHasSelection) genieBadges.push({ label: "Selection active" });
  } else if (focusedCell) {
    genieBadges.push({ label: `Cell #${focusedIndex + 1} (${focusedLang})` });
  }
  if (activeCellError) genieBadges.push({ label: "Error attached", tone: "err" });

  const startSideResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const left = sideRef.current?.getBoundingClientRect().left ?? 0;
    setSideResizing(true);
    const onMove = (ev: MouseEvent) => {
      setSideWidth(Math.max(220, Math.min(460, ev.clientX - left)));
    };
    const onUp = () => {
      setSideResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const insertFromCatalog = (item: CatalogItem) => {
    if (!activeTab) {
      const { text } = catalogSnippet(item, "text");
      navigator.clipboard?.writeText(text).then(
        () => setNotice(`Copied ${text}`),
        () => {},
      );
      return;
    }
    if (activeTab.format === "script") {
      const snip = catalogSnippet(item, "python");
      scriptEditor.current?.insert(snip.text, snip.block);
      return;
    }
    const target = focusedCell ?? activeTab.cells[0];
    if (!target) return;
    // Tables and volumes come as a starter query in the cell's own language.
    const lang = languageOf(target.source);
    const { text, block } = catalogSnippet(item, lang === "python" || lang === "sql" ? lang : "text");
    const ed = editors.current.get(target.id);
    if (ed) {
      ed.insert(text, block);
      return;
    }
    // Target cell is currently rendered Markdown; switch it into edit mode and append.
    updateCells(activeTab.path, (cs) =>
      cs.map((c) => (c.id === target.id ? { ...c, source: c.source ? `${c.source}${text}` : text } : c)),
    );
    setEditingMd((s) => new Set([...s, target.id]));
  };

  const insertSecretSnippet = (code: string) => {
    if (!activeTab) return;
    if (activeTab.format === "script") {
      scriptEditor.current?.insert(code, true);
      return;
    }
    const target = focusedCell ?? activeTab.cells[0];
    if (!target) {
      addCell(activeTab.path, activeTab.cells.length, code);
      return;
    }
    const lang = languageOf(target.source);
    const ed = editors.current.get(target.id);
    if (lang === "python" && ed) {
      ed.insert(code, true);
      return;
    }
    const afterIdx = focusedCell ? focusedIndex + 1 : activeTab.cells.length;
    addCell(activeTab.path, afterIdx, code);
  };

  const openQuickSecret = async () => {
    try {
      const st = await SecretService.State(profile).catch(() => null);
      setAsk({
        kind: "quick-secret",
        catalog: st?.defaultCatalog ?? "",
        schema: st?.defaultSchema ?? "",
      });
    } catch {
      setAsk({ kind: "quick-secret", catalog: "", schema: "" });
    }
  };

  const showSecrets = props.includeSecrets !== false;
  const visibleSides = (Object.keys(SIDE_LABELS) as Side[]).filter((s) => (s !== "secrets" || showSecrets) && (s !== "outline" || enabled("D4")));

  return (
    <div
      className={`sql notebook${genieOpen ? " with-genie" : ""}`}
      style={
        {
          ["--side-width" as string]: `${sideWidth}px`,
          ...(genieOpen ? { ["--genie-width" as string]: `${genieWidth}px` } : {}),
        } as React.CSSProperties
      }
      data-file-drop-target
    >
      <aside className="side" ref={sideRef} aria-label="Notebooks">
        <div
          className={`side-resizer${sideResizing ? " active" : ""}`}
          onMouseDown={startSideResize}
          title="Drag to resize sidebar"
        />
        <div className="side-tabs" role="tablist">
          {visibleSides.map((s) => (
            <button key={s} role="tab" aria-selected={side === s} onClick={() => setSide(s)}>
              {SIDE_LABELS[s]}
            </button>
          ))}
        </div>
        <CatalogTree
          profile={profile}
          authEpoch={props.authEpoch}
          includeVolumes={props.includeVolumes}
          visibility={ws.meta.visibility}
          hidden={side !== "catalog"}
          onInsert={insertFromCatalog}
          onOpenVolume={props.onOpenVolume}
        />
        {side === "outline" && enabled("D4") && (activeTab ? <Outline
          key={JSON.stringify([activeTab.path, sessionCluster])}
          profile={profile} path={activeTab.path} session={sessionCluster} runs={runs}
          cells={activeTab.format === "notebook" ? activeTab.cells : [{id:scriptRunKey(activeTab.path),title:activeTab.name,source:activeTab.scriptContent}]}
          onSelect={id=>{
            const cell=document.getElementById("outline-"+id);
            cell?.scrollIntoView({block:"center"});
            cell?.focus({preventScroll:true});
            if(editors.current.has(id)) focusCell(id,"start");
          }}/> : <div className="empty">Open a notebook to see its outline.</div>)}
        {side === "secrets" && showSecrets && (
          <NotebookSecretsPanel
            profile={profile}
            authEpoch={props.authEpoch}
            readOnly={sec.readOnly}
            visibility={ws.meta.visibility}
            onInsertSnippet={insertSecretSnippet}
            onNotice={setNotice}
          />
        )}
        {side === "workspace" && (
          <>
            <PlaceBanner kind="workspace" title="Workspace" detail={shortHost(ws.profile.host)}>
              Python notebooks and .py files stored in Databricks. Edits stay on this computer until you save with {SAVE_KEYS}.
            </PlaceBanner>
            <WorkspacePanel
              kind={NOTEBOOKS}
              profile={profile}
              reloadKey={wsKey}
              current={activeTab?.remote?.path}
              onOpen={openRemote}
            />
          </>
        )}
        {side === "scratch" && (
          <>
            <PlaceBanner
              kind="scratch"
              title="Scratch"
              detail={dir}
              detailTitle={dir}
              onReveal={dir ? () => DesktopService.RevealPath(dir).catch((e) => setNotice(errorText(e))) : undefined}
            >
              Local notebooks and Python scripts on this computer, saved as you type. Not in Databricks until you publish.
            </PlaceBanner>
            <div className="side-body">
              <ScratchPanel
                files={files}
                current={activeTab && !activeTab.remote ? activeTab.path : undefined}
                onOpen={openPath}
                onDelete={(paths) => paths.length && setAsk({ kind: "delete", paths })}
                onRename={renameFile}
                onReveal={(p) => DesktopService.RevealPath(p).catch((e) => setNotice(errorText(e)))}
                searchQuery={searchQuery}
                onSearchChange={setSearchQuery}
                allTags={allTags}
                activeTags={selectedTags}
                onToggleTag={(t) =>
                  setSelectedTags((xs) => (xs.includes(t) ? xs.filter((x) => x !== t) : [...xs, t]))
                }
                onClearTags={() => setSelectedTags([])}
                showKindFilter
                kindFilter={kindFilter}
                onKindFilterChange={setKindFilter}
                ext=".py"
                empty="No scratch notebooks or scripts yet. Use ＋ above to start one."
              />
              <div className="scratch-foot">
                <button className="link" onClick={pickFile}>
                  Open a .py file from elsewhere…
                </button>
              </div>
            </div>
          </>
        )}
        {side === "history" && (
          <HistoryPanel
            entries={history}
            currentFilePath={activeTab?.path}
            emptyText="No Python runs recorded in this workspace yet."
            insertLabel={activeTab?.format === "script" ? "Insert" : "Add cell"}
            onInsert={(code) => {
              if (!activeTab) return;
              if (activeTab.format === "script") {
                scriptEditor.current?.insert(code);
              } else {
                const afterIdx = focusedCell ? focusedIndex + 1 : activeTab.cells.length;
                addCell(activeTab.path, afterIdx, code);
              }
            }}
            onOpenNewTab={openNewScriptWithCode}
            onOpenFile={openPath}
          />
        )}
      </aside>

      <section className="work">
        <div className="tabstrip" role="tablist" aria-label="Open notebooks and scripts">
          {tabs.map((t) => (
            <div
              key={t.path}
              className="qtab"
              role="tab"
              aria-selected={t.path === active}
              title={t.remote ? `Workspace: ${t.remote.path}` : t.path}
            >
              {renaming?.path === t.path ? (
                <input
                  className="qtab-input"
                  autoFocus
                  aria-label="File name"
                  value={renaming.value}
                  onChange={(e) => setRenaming({ path: t.path, value: e.target.value })}
                  onFocus={(e) => {
                    const dot = e.target.value.toLowerCase().lastIndexOf(".py");
                    e.target.setSelectionRange(0, dot > 0 ? dot : e.target.value.length);
                  }}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitRename();
                    if (e.key === "Escape") setRenaming(null);
                  }}
                />
              ) : (
                <button
                  className="qtab-name"
                  onClick={() => setActive(t.path)}
                  onDoubleClick={() => !t.remote && setRenaming({ path: t.path, value: t.name })}
                >
                  {t.remote && <WsIcon kind="cloud" className="qtab-ws" />}
                  {t.format === "script" && <span className="kind-pill kind-script tab-kind">PY</span>}
                  <span className="qtab-label">
                    {t.remote && t.remote.kind !== "file" ? t.name.replace(/\.py$/i, "") : t.name}
                  </span>
                  {sessions[t.path] && (
                    <span className="session-dot" title="Has a live Python session" aria-label="live session" />
                  )}
                  {t.remote?.unsaved ? (
                    <span className="unsaved remote" title={`Not saved to the workspace. ${SAVE_KEYS} saves it.`}>
                      {" "}
                      ●
                    </span>
                  ) : (
                    t.dirty && (
                      <span className="unsaved" title="Saving…">
                        {" "}
                        ●
                      </span>
                    )
                  )}
                </button>
              )}
              <button className="qtab-close" aria-label={`Close ${t.name}`} onClick={() => closeTab(t.path)}>
                ×
              </button>
            </div>
          ))}
          <button className="qtab-add" onClick={newTab} aria-label="New notebook" title="New Databricks notebook">
            ＋
          </button>
          <button
            className="qtab-add qtab-add-script"
            onClick={newScriptTab}
            aria-label="New Python script"
            title="New plain Python script (.py)"
          >
            ＋ .py
          </button>
        </div>

        <div className="toolbar">
          {activeTab?.format === "script" ? (
            <button
              className="btn primary"
              onClick={() => activeTab && runScript(activeTab.path)}
              disabled={!activeTab || anyRunning || !compute}
              title={`Run selection, or whole script (${RUN_KEYS})`}
            >
              {scriptHasSelection ? "Run selection" : "Run script"} <span className="keys">{RUN_KEYS}</span>
            </button>
          ) : (
            <button
              className="btn primary"
              onClick={() => activeTab && runAll(activeTab.path)}
              disabled={!activeTab || anyRunning || !compute}
            >
              Run all
            </button>
          )}
          {anyRunning && (
            <button className="btn" onClick={() => activeTab && stopNotebook(activeTab.path)}>
              Stop
            </button>
          )}
          {activeTab && !activeTab.remote && (
            <button
              className="btn"
              onClick={() => toggleTabFormat(activeTab.path)}
              title={
                activeTab.format === "script"
                  ? "Add Databricks notebook cell headers to edit in cell mode"
                  : "Convert to a plain Python script without Databricks cell headers"
              }
            >
              {activeTab.format === "script" ? "To notebook" : "To script"}
            </button>
          )}
          {activeTab?.remote ? (
            <>
              <button
                className="btn"
                onClick={() => saveToWorkspace(activeTab.path)}
                disabled={!activeTab.remote.unsaved || pushing.includes(activeTab.path)}
                title={`Save to ${activeTab.remote.path}`}
              >
                {pushing.includes(activeTab.path) ? "Saving…" : "Save"} <span className="keys">{SAVE_KEYS}</span>
              </button>
              <span className="ws-status" title={activeTab.remote.path}>
                {activeTab.remote.unsaved ? (
                  <>
                    Not saved to workspace ·{" "}
                    <button className="link" onClick={() => setAsk({ kind: "revert", path: activeTab.path })}>
                      Discard
                    </button>
                  </>
                ) : (
                  <>Saved to workspace {relativeTime(activeTab.remote.modifiedAt)}</>
                )}
              </span>
            </>
          ) : (
            <>
              <button
                className="btn"
                onClick={() => activeTab && saveToWorkspace(activeTab.path)}
                disabled={!activeTab}
                title="Publish to the Databricks workspace"
              >
                Publish… <span className="keys">{SAVE_KEYS}</span>
              </button>
              <button
                className="btn"
                onClick={() =>
                  activeTab &&
                  setAsk({
                    kind: "convert-local",
                    path: activeTab.path,
                    name: activeTab.name,
                    isNotebook: activeTab.format === "notebook",
                  })
                }
                disabled={!activeTab}
                title="Save or move this scratchpad into a permanent local project folder"
              >
                To project…
              </button>
            </>
          )}
          <span className="toolbar-gap" />
          <label className="muted" htmlFor="cluster-select">
            Compute
          </label>
          <select
            id="cluster-select"
            aria-label="Compute"
            className="input select"
            value={clusterId}
            onChange={(e) => setClusterId(e.target.value)}
          >
            <option value={SERVERLESS}>Serverless</option>
            <optgroup label={clusters.length ? "All-purpose clusters" : clusterError ? "Clusters unavailable" : "No all-purpose clusters"}>
              {clusters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </optgroup>
          </select>
          {cluster && (
            <span className={clusterReady ? "badge ok" : "badge"} title={cluster.stateMessage || undefined}>
              {stateLabel(cluster.state)}
            </span>
          )}
          {canStart && (
            <button
              className="btn small"
              onClick={() => (sec.confirmComputeStart ? setAsk({ kind: "start", cluster }) : startCluster(cluster))}
            >
              Start
            </button>
          )}
          {showSecrets && !sec.readOnly && activeTab && (
            <button
              className="btn small"
              onClick={openQuickSecret}
              title="Add a new Unity Catalog secret and insert dbutils.secrets.get(...) into this notebook"
            >
              ＋ Secret
            </button>
          )}
          {activeTab && props.onGraduateFile && (
            <button
              className="btn small"
              title="Graduate this notebook into a Databricks Asset Bundle project for Git & Dev/Test/Prod deployment"
              onClick={() =>
                props.onGraduateFile?.({
                  path: activeTab.path,
                  name: activeTab.name,
                  kind: activeTab.format === "script" ? "python" : "notebook",
                })
              }
            >
              ◩ To Project
            </button>
          )}
          {!genieDisabled && (
            <button
              className="btn genie-toggle"
              aria-pressed={genieOpen}
              onClick={() => setGenieOpen((o) => !o)}
              title={`Toggle Genie Code CLI assistant (${GENIE_KEYS})`}
            >
              <GenieIcon className="genie-spark" /> Genie <span className="keys">{GENIE_KEYS}</span>
            </button>
          )}
        </div>

        {activeTab && (
          <div className="nb-session">
            {serverless ? (
              <span className="muted">Serverless compute</span>
            ) : cluster ? (
              <span className="muted" title={cluster.id}>
                {runtimeLabel(cluster.runtime)} · {accessLabel(cluster.accessMode)}
                {cluster.singleUser ? ` (${cluster.singleUser})` : ""} · {cluster.workers}
                {cluster.autoStopMinutes > 0 ? ` · stops after ${cluster.autoStopMinutes} min idle` : ""}
              </span>
            ) : (
              <span className="muted">
                {clusterError || "No all-purpose cluster found. Create one in Databricks to run notebooks here."}
              </span>
            )}
            <span className="toolbar-gap" />
            {sessionCluster ? (
              <>
                <span>
                  {sessionCluster === clusterId ? (
                    <>
                      <span className="session-dot" aria-hidden="true" /> Python session on {sessionName}
                    </>
                  ) : (
                    <>Session on {sessionName}. Running a cell here starts a new one on the chosen compute.</>
                  )}
                </span>
                <button className="btn small" onClick={() => resetSession(activeTab.path)} title="End the session and clear its variables">
                  End session
                </button>
              </>
            ) : (
              <span className="muted">No session yet. The first cell you run starts one.</span>
            )}
            <button className="btn small" onClick={() => clearOutputs(activeTab.path)}>
              Clear outputs
            </button>
          </div>
        )}

        {activeTab && !activeTab.remote && (
          <TagBar
            tags={activeTab.tags}
            allTags={allTags}
            onChange={(next) => updateTags(activeTab.path, next)}
          />
        )}

        {externalChange && externalChange.path === activeTab?.path && (
          <div className="sql-notice" role="status">
            <span>{activeTab.name} was modified on disk outside dbx-desktop.</span>
            <span className="row">
              <button
                className="link"
                onClick={() => {
                  const ext = externalChange;
                  const nextFmt: "notebook" | "script" = isNotebookSource(ext.content) ? "notebook" : "script";
                  if (nextFmt === "script") scriptEditor.current?.replace(ext.path, ext.content);
                  setTabs((ts) =>
                    ts.map((t) =>
                      t.path === ext.path
                        ? {
                            ...t,
                            format: nextFmt,
                            cells: nextFmt === "notebook" ? parseNotebook(ext.content) : [newCell(ext.content)],
                            scriptContent: nextFmt === "script" ? ext.content : "",
                            saved: ext.content,
                            hash: ext.hash,
                            dirty: false,
                          }
                        : t,
                    ),
                  );
                  setExternalChange(null);
                }}
              >
                Reload from disk
              </button>
              <button
                className="link"
                onClick={() => {
                  setExternalChange(null);
                  saveNow(activeTab.path);
                }}
              >
                Keep mine
              </button>
            </span>
          </div>
        )}

        {(notice || (clusterError && clusters.length > 0)) && (
          <div className="sql-notice" role="status">
            <span>{notice || clusterError}</span>
            {notice && (
              <button className="link" onClick={() => setNotice("")}>
                Dismiss
              </button>
            )}
          </div>
        )}

        {activeTab?.format === "script" ? (
          <div className="script-work">
            <div className="editor-pane script-editor-pane">
              <ScriptEditor
                ref={scriptEditor}
                docKey={activeTab.path}
                initial={activeTab.scriptContent}
                onChange={updateScript}
                onSelectionChange={setScriptHasSelection}
                onRun={() => runScript(activeTab.path)}
              />
            </div>
            <div className="results-pane script-out-pane" aria-live="polite">
              {scriptRun ? (
                <CellOutput
                  run={scriptRun}
                  onCancel={() => NotebookService.CancelCell(scriptRun.runId).catch(() => {})}
                  onFixWithGenie={() => {
                    setGenieOpen(true);
                    setGenieQueue({
                      id: crypto.randomUUID(),
                      prompt: "Fix the error in this Python script and explain what caused it.",
                    });
                  }}
                />
              ) : (
                <div className="empty">
                  Run the script or a selection with {RUN_KEYS}. Saved as a plain <span className="mono">.py</span> file
                  without Databricks notebook cell headers.
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="nb-cells">
          {activeTab ? (
            <>
              {activeTab.cells.map((cell, i) => {
                const lang = languageOf(cell.source);
                const plan = lang === "markdown" ? planCell(cell.source) : null;
                const showMd = lang === "markdown" && !editingMd.has(cell.id) && plan?.kind === "markdown";
                const run = runs[cell.id];
                const isFocused = focused[activeTab.path] === cell.id;
                const path = activeTab.path;
                return (
                  <div key={cell.id} id={"outline-"+cell.id} tabIndex={-1}>
                    <div className={`nb-cell${isFocused ? " focused" : ""}`} data-lang={lang}>
                      <div className="nb-cell-bar">
                        <span className="nb-cell-lang">
                          {lang === "python" ? "Python" : lang === "sql" ? "SQL" : lang === "markdown" ? "Markdown" : "Other"}
                        </span>
                        {cell.title && <span className="nb-cell-title">{cell.title}</span>}
                        <span className="toolbar-gap" />
                        {lang !== "markdown" && (
                          <>
                            <button
                              className="icon-btn"
                              title={`Run cell (${RUN_KEYS})`}
                              aria-label="Run cell"
                              disabled={!!run && run.phase !== "done"}
                              onClick={() => runCell(path, cell.id)}
                            >
                              ▶
                            </button>
                            <button
                              className="icon-btn"
                              title="Run this cell and all below"
                              aria-label="Run this cell and all below"
                              disabled={anyRunning}
                              onClick={() => runFrom(path, cell.id)}
                            >
                              ↧
                            </button>
                          </>
                        )}
                        {lang === "markdown" && (
                          <button
                            className="icon-btn"
                            title={showMd ? "Edit" : "Show rendered"}
                            aria-label={showMd ? "Edit Markdown" : "Show rendered Markdown"}
                            onClick={() =>
                              setEditingMd((s) => {
                                const n = new Set(s);
                                if (showMd) n.add(cell.id);
                                else n.delete(cell.id);
                                return n;
                              })
                            }
                          >
                            {showMd ? "✎" : "✓"}
                          </button>
                        )}
                        <button
                          className="icon-btn"
                          title="Move up"
                          aria-label="Move cell up"
                          disabled={i === 0}
                          onClick={() => moveCell(path, cell.id, -1)}
                        >
                          ↑
                        </button>
                        <button
                          className="icon-btn"
                          title="Move down"
                          aria-label="Move cell down"
                          disabled={i === activeTab.cells.length - 1}
                          onClick={() => moveCell(path, cell.id, 1)}
                        >
                          ↓
                        </button>
                        <button
                          className="icon-btn"
                          title="Delete cell"
                          aria-label="Delete cell"
                          onClick={() => deleteCell(path, cell.id)}
                        >
                          ×
                        </button>
                      </div>
                      {showMd && plan?.kind === "markdown" ? (
                        <div
                          className="nb-md"
                          onDoubleClick={() => {
                            setEditingMd((s) => new Set(s).add(cell.id));
                            focusCell(cell.id, "end");
                          }}
                          title="Double-click to edit"
                        >
                          {plan.text.trim() ? <Markdown text={plan.text} /> : <span className="muted">Empty Markdown cell</span>}
                        </div>
                      ) : (
                        <CellEditor
                          completion={completionScope}
                          ref={getEditorRef(cell.id)}
                          initial={cell.source}
                          autoFocus={pendingFocus.current?.id === cell.id ? pendingFocus.current.where : undefined}
                          onChange={(text) => setCellSource(path, cell.id, text)}
                          onRun={() =>
                            lang === "markdown"
                              ? setEditingMd((s) => new Set([...s].filter((x) => x !== cell.id)))
                              : runCell(path, cell.id)
                          }
                          onRunAdvance={() => {
                            if (lang === "markdown") {
                              setEditingMd((s) => new Set([...s].filter((x) => x !== cell.id)));
                              moveOn(path, i);
                            } else {
                              runAdvance(path, cell.id);
                            }
                          }}
                          onLeave={(dir) => {
                            const j = dir === "up" ? i - 1 : i + 1;
                            const other = activeTab.cells[j];
                            if (other) focusCell(other.id, dir === "up" ? "end" : "start");
                          }}
                          onFocus={() => setFocused((f) => ({ ...f, [path]: cell.id }))}
                        />
                      )}
                      {run && (
                        <CellOutput
                          run={run}
                          onCancel={() => {
                            if (run.phase === "queued") stopNotebook(path);
                            else NotebookService.CancelCell(run.runId).catch(() => {});
                          }}
                          onFixWithGenie={() => {
                            setFocused((f) => ({ ...f, [path]: cell.id }));
                            setGenieOpen(true);
                            setGenieQueue({
                              id: crypto.randomUUID(),
                              prompt: `Fix the error in cell #${i + 1} and explain what caused it.`,
                            });
                          }}
                        />
                      )}
                    </div>
                    <div className="nb-add">
                      <button className="link" onClick={() => addCell(path, i + 1)}>
                        ＋ Python
                      </button>
                      <button className="link" onClick={() => addCell(path, i + 1, "%sql\n")}>
                        ＋ SQL
                      </button>
                      <button className="link" onClick={() => addCell(path, i + 1, "%md\n")}>
                        ＋ Markdown
                      </button>
                    </div>
                  </div>
                );
              })}
              <p className="nb-hint muted">
                {RUN_KEYS} runs a cell; Shift+Return runs it and moves to the next. SQL cells run with spark.sql in the
                same session, so they see temporary views made in Python.
              </p>
            </>
          ) : (
            <div className="empty">
              {loaded ? (
                <>
                  No notebook or script is open.{" "}
                  <button className="link" onClick={newTab}>
                    New notebook
                  </button>
                  {" · "}
                  <button className="link" onClick={newScriptTab}>
                    New Python script
                  </button>
                </>
              ) : (
                "Loading…"
              )}
            </div>
          )}
          </div>
        )}
      </section>

      {genieOpen && !genieDisabled && (
        <GeniePanel
          surface="notebook"
          profile={profile}
          workspaceName={displayName(ws)}
          isProd={sec.isStrictOrProd}
          readOnly={sec.readOnly || sec.genieMode === "ask"}
          defaultMode={sec.genieMode === "edit" ? "edit" : "ask"}
          docKey={activeTab?.path ?? ""}
          fileName={activeTab?.name ?? ""}
          contextBadges={genieBadges}
          hasError={!!activeCellError}
          hasSelection={activeTab?.format === "script" ? scriptHasSelection : false}
          hasContent={
            activeTab?.format === "script"
              ? !!activeTab.scriptContent.trim()
              : !!activeTab?.cells.some((c) => c.source.trim())
          }
          cellLang={activeTab?.format === "script" ? "python" : focusedLang}
          queuedPrompt={genieQueue}
          getContext={getGenieContext}
          onFileUpdated={applyGenieFileUpdate}
          onUndoFileEdit={undoGenieFileUpdate}
          onInsertCode={insertGenieCell}
          onReplaceCode={replaceGenieCell}
          onReplaceNotebook={replaceGenieNotebook}
          onClose={() => setGenieOpen(false)}
          onWidthChange={setGenieWidth}
        />
      )}

      {ask?.kind === "prod-run" && (
        <ConfirmDialog
          title="Run Python on production?"
          confirmLabel="Run"
          danger
          onClose={() => setAsk(null)}
          onConfirm={() => {
            const { path, ids, compute: c, scriptCode } = ask;
            setAsk(null);
            prodOk.current.add(`${path}\n${c.id}`);
            if (scriptCode !== undefined) executeScript(path, scriptCode);
            else checkSql(path, ids);
          }}
        >
          <p>
            {ask.startsCluster ? (
              <>
                This starts <strong>{ask.compute.name}</strong> (billed until it stops) and opens a Python session in{" "}
                <strong>{displayName(ws)}</strong>, a production workspace. Python cells can read and change any data
                you have access to.
              </>
            ) : (
              <>
                This starts a Python session on <strong>{ask.compute.name}</strong> in <strong>{displayName(ws)}</strong>,
                a production workspace. Python cells can read and change any data you have access to. You are asked once
                per notebook and compute.
              </>
            )}
          </p>
        </ConfirmDialog>
      )}
      {ask?.kind === "sql-run" && (
        <ConfirmDialog
          title={ask.risk === "destructive" ? "Run this destructive statement?" : "Run this data-changing statement?"}
          confirmLabel="Run"
          danger
          requireText={requiresTypedConfirmation(ask.risk, sec) ? ws.profile.name : undefined}
          onClose={() => setAsk(null)}
          onConfirm={() => {
            const { path, ids } = ask;
            setAsk(null);
            execute(path, ids);
          }}
        >
          <p>
            {ask.risk === "destructive"
              ? "A SQL cell removes or replaces data or objects"
              : "A SQL cell changes data or objects"}{" "}
            in <strong>{displayName(ws)}</strong>
            {ws.meta.prod ? ", a production workspace." : "."}
          </p>
          <pre className="confirm-sql">{ask.statement}</pre>
        </ConfirmDialog>
      )}
      {ask?.kind === "start" && (
        <ConfirmDialog
          title={`Start ${ask.cluster.name}?`}
          confirmLabel="Start cluster"
          onClose={() => setAsk(null)}
          onConfirm={() => {
            const c = ask.cluster;
            setAsk(null);
            startCluster(c);
          }}
        >
          <p>
            A running cluster is billed until it stops. This starts it in <strong>{displayName(ws)}</strong>, a
            production workspace.
          </p>
        </ConfirmDialog>
      )}
      {ask?.kind === "save" && (
        <SaveToWorkspaceDialog
          kind={NOTEBOOKS}
          profile={profile}
          defaultName={ask.name}
          defaultFormat={ask.format}
          note="The scratch copy is removed once it is published. Cell outputs are not saved."
          onClose={() => setAsk(null)}
          onSave={async (folder, name, opts) => {
            const oldPath = ask.path;
            await saveNow(oldPath);
            const t = await NotebookService.SaveNotebookToWorkspace(
              profile,
              oldPath,
              folder,
              name,
              opts.format,
              opts.keepLocal,
            );
            setAsk(null);
            const published = toTab(t);
            if (opts.keepLocal) {
              setTabs((ts) => (ts.some((x) => x.path === published.path) ? ts : [...ts, published]));
              setActive(published.path);
              setNotice(`Published a copy to ${published.remote?.path ?? folder}. Your local scratchpad was kept.`);
            } else {
              // Keep the cells (and so their outputs) when format didn't change, and point the tab at the new copy.
              setTabs((ts) =>
                ts
                  .filter((x) => x.path !== published.path || x.path === oldPath)
                  .map((x) =>
                    x.path === oldPath
                      ? {
                          ...x,
                          path: published.path,
                          name: published.name,
                          format: published.format,
                          cells: published.format === x.format ? x.cells : published.cells,
                          scriptContent: published.scriptContent,
                          saved: published.saved,
                          hash: published.hash,
                          dirty: false,
                          remote: published.remote,
                        }
                      : x,
                  ),
              );
              movePath(oldPath, published.path);
              setNotice("");
            }
            setWsKey((n) => n + 1);
            if (side === "scratch") loadFiles();
          }}
        />
      )}
      {ask?.kind === "convert-local" && (
        <ConvertToLocalDialog
          name={ask.name}
          isNotebook={ask.isNotebook}
          onClose={() => setAsk(null)}
          onConvert={async (opts) => {
            const oldPath = ask.path;
            await saveNow(oldPath);
            const t = await NotebookService.ConvertNotebookToLocalFile(
              profile,
              oldPath,
              opts.stripNotebookHeader,
              opts.keepCopy,
            );
            setAsk(null);
            if (!t?.file?.path) return;
            const converted = toTab(t);
            if (opts.keepCopy) {
              setTabs((ts) => (ts.some((x) => x.path === converted.path) ? ts : [...ts, converted]));
              setActive(converted.path);
              setNotice(`Copied to ${converted.path}. Your scratchpad was kept.`);
            } else {
              setTabs((ts) =>
                ts
                  .filter((x) => x.path !== converted.path || x.path === oldPath)
                  .map((x) =>
                    x.path === oldPath
                      ? {
                          ...x,
                          path: converted.path,
                          name: converted.name,
                          format: converted.format,
                          cells: converted.format === x.format ? x.cells : converted.cells,
                          scriptContent: converted.scriptContent,
                          saved: converted.saved,
                          hash: converted.hash,
                          tags: converted.tags,
                          dirty: false,
                          remote: undefined,
                        }
                      : x,
                  ),
              );
              movePath(oldPath, converted.path);
              setNotice(`Moved to ${converted.path}`);
            }
            loadTags();
            if (side === "scratch") loadFiles();
          }}
        />
      )}
      {ask?.kind === "conflict" && (
        <ConflictDialog
          name={tabs.find((t) => t.path === ask.path)?.name.replace(/\.py$/i, "") ?? ""}
          remotePath={tabs.find((t) => t.path === ask.path)?.remote?.path ?? ""}
          missing={ask.missing}
          onClose={() => setAsk(null)}
          onOverwrite={() => {
            const path = ask.path;
            setAsk(null);
            saveToWorkspace(path, true);
          }}
          onLoadRemote={() => {
            const path = ask.path;
            setAsk(null);
            loadRemote(path);
          }}
        />
      )}
      {ask?.kind === "revert" && (
        <ConfirmDialog
          title="Discard your edits?"
          confirmLabel="Discard edits"
          danger
          onClose={() => setAsk(null)}
          onConfirm={() => {
            const path = ask.path;
            setAsk(null);
            loadRemote(path);
          }}
        >
          <p>
            This replaces the notebook with the version saved in the workspace,{" "}
            <span className="mono">{tabs.find((t) => t.path === ask.path)?.remote?.path}</span>. It cannot be undone.
          </p>
        </ConfirmDialog>
      )}
      {ask?.kind === "delete" && (
        <DeleteDialog
          paths={ask.paths}
          names={ask.paths.map((p) => files.find((f) => f.path === p)?.name ?? p.split(/[\\/]/).pop() ?? p)}
          open={tabs.filter((t) => ask.paths.includes(t.path)).length}
          trash={hasTrash}
          plural="scratch notebooks"
          onClose={() => setAsk(null)}
          onConfirm={() => {
            const paths = ask.paths;
            setAsk(null);
            deleteFiles(paths);
          }}
        />
      )}
      {ask?.kind === "quick-secret" && (
        <CreateSecretDialog
          profile={profile}
          initialCatalog={ask.catalog}
          initialSchema={ask.schema}
          visibility={ws.meta.visibility}
          title="Add Unity Catalog secret & insert"
          submitLabel="Create & insert"
          onClose={() => setAsk(null)}
          onCreated={(res) => {
            setAsk(null);
            insertSecretSnippet(pythonDbutilsSnippet(res.secret.catalog, res.secret.schema, res.secret.name));
            const warn = res.shareWarnings?.length ? ` (${res.shareWarnings[0]})` : "";
            setNotice(
              `Created ${res.secret.fullName}${res.shareApplied ? " & shared" : ""} and inserted dbutils.secrets.get(...) into notebook.${warn}`,
            );
          }}
        />
      )}
    </div>
  );
}
