import { useCallback, useEffect, useRef, useState } from "react";
import { Events } from "@wailsio/runtime";
import { DesktopService, SQLService, type Completion, type QueryTab, type RemoteFile, type Warehouse, type Workspace } from "../../bindings/dbx-desktop";
import type { File as QueryFile, HistoryEntry } from "../../bindings/dbx-desktop/internal/queries/models";
import type { Result } from "../../bindings/dbx-desktop/internal/sqlexec/models";
import { ConfirmDialog } from "../dialogs";
import { GenieIcon, GeniePanel, type GenieContextBadge, type GenieRunContext } from "../genie/GeniePanel";
import type { GenieMode } from "../genie/model";
import { displayName, errorText, relativeTime, shortHost, stateLabel } from "../lib";
import { classify, type Risk } from "../sqlsplit";
import { effectiveSecurity, isSqlBlocked, needsSqlConfirm, requiresTypedConfirmation } from "../workspaces/model";
import { catalogSnippet } from "./catalogs";
import { CatalogTree } from "./CatalogTree";
import { toCSV } from "./csv";
import { Editor, type EditorHandle } from "./Editor";
import { HistoryPanel } from "./HistoryPanel";
import { Workbook, type Seed } from "../workbook/Workbook";
import { enabled } from "../shared/features";
import { initialLayout, schemaKey, type Layout } from "./explore";
import { ExploreResult } from "./ExploreResult";
import { ResultsGrid } from "./ResultsGrid";
import { PlaceBanner, ScratchPanel, TagBar } from "./ScratchFiles";
import { ConflictDialog, ConvertToLocalDialog, SaveToWorkspaceDialog, WorkspacePanel, WsIcon } from "./WorkspaceFiles";
import { suggestedName } from "./wspath";

interface Tab {
  path: string;
  name: string;
  content: string;
  hash: string;
  tags: string[];
  /** True while the editor holds changes not yet written to the file. */
  dirty: boolean;
  /** Set when the file is the local copy of a workspace file. */
  remote?: RemoteFile;
}

function toTab(t: QueryTab): Tab {
  return {
    path: t.file.path,
    name: t.file.name,
    content: t.content,
    hash: t.hash ?? "",
    tags: t.tags ?? t.file.tags ?? [],
    dirty: false,
    remote: t.remote ?? undefined,
  };
}

interface Run {
  runId: string;
  statement: string;
  startedAt: number;
  result?: Result;
  layout?: Layout;
  origin: string;
}

type Side = "catalog" | "scratch" | "workspace" | "history";

const SIDE_LABELS: Record<Side, string> = {
  catalog: "Catalog",
  scratch: "Scratch",
  workspace: "Workspace",
  history: "History",
};

type Ask =
  | { kind: "run"; statement: string; risk: Risk }
  | { kind: "start"; wh: Warehouse }
  | { kind: "stop"; wh: Warehouse }
  | { kind: "save"; path: string; name: string }
  | { kind: "convert-local"; path: string; name: string }
  | { kind: "conflict"; path: string; missing: boolean }
  | { kind: "revert"; path: string }
  | { kind: "delete"; paths: string[] }
  | null;

const SAVE_DELAY_MS = 700;
const WAREHOUSE_REFRESH_MS = 30_000;
const isMac = navigator.userAgent.includes("Mac");
const RUN_KEYS = isMac ? "⌘ Return" : "Ctrl+Enter";
const FORMAT_KEYS = isMac ? "⇧⌥F" : "Shift+Alt+F";
const SAVE_KEYS = isMac ? "⌘S" : "Ctrl+S";
const GENIE_KEYS = isMac ? "⌘I" : "Ctrl+I";

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

function Elapsed(props: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 250);
    return () => clearInterval(t);
  }, []);
  return <>{Math.floor((Date.now() - props.since) / 1000)} s</>;
}

export function SqlView(props: {
  workspace: Workspace;
  visible: boolean;
  authEpoch?: number;
  includeVolumes?: boolean;
  openRequest?: Completion | null;
  workbookRequest?: {id:string;path:string};
  onSearchAll?: (term: string) => void;
  draftQuery?: { id: string; sql: string } | null;
  onOpenVolume?: (path: string) => void;
  onGraduateFile?: (req: { path: string; name: string; kind: "sql" | "notebook" | "python" }) => void;
}) {
  const ws = props.workspace;
  const profile = ws.profile.name;
  const sec = effectiveSecurity(ws.meta);
  const genieDisabled = sec.genieMode === "disabled";

  const [loaded, setLoaded] = useState(false);
  const [dir, setDir] = useState("");
  /** True when deleted scratch files go to the system trash. */
  const [hasTrash, setHasTrash] = useState(false);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState("");
  const [runs, setRuns] = useState<Record<string, Run>>({});
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseId, setWarehouseId] = useState("");
  const [warehouseError, setWarehouseError] = useState("");
  const [side, setSide] = useState<Side>("catalog");
  const [sideWidth, setSideWidth] = useState(264);
  const [sideResizing, setSideResizing] = useState(false);
  const sideRef = useRef<HTMLElement>(null);
  const [files, setFiles] = useState<QueryFile[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [allTags, setAllTags] = useState<string[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [ask, setAsk] = useState<Ask>(null);
  const [notice, setNotice] = useState("");
  const [externalChange, setExternalChange] = useState<{ path: string; content: string; hash: string } | null>(null);
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  /** Paths of tabs being uploaded to the workspace. */
  const [pushing, setPushing] = useState<string[]>([]);
  /** Bumped after each workspace save so the Workspace panel refreshes. */
  const [wsKey, setWsKey] = useState(0);
  const [book, setBook] = useState<Seed>();
  const [recentBook,setRecentBook]=useState<{id:string;path:string}>();
  useEffect(()=>{
    if(!props.workbookRequest||!enabled("A2")||!enabled("A3"))return;
    setBook(current=>current??{sql:""});
    setRecentBook(props.workbookRequest);setShowBook(true);
  },[props.workbookRequest]);
  const [showBook, setShowBook] = useState(false);
  const inBook = !!book && showBook && enabled("A2") && enabled("A3");
  useEffect(()=>{ if (props.draftQuery || props.openRequest) setShowBook(false); },[props.draftQuery,props.openRequest]);
  const [genieOpen, setGenieOpen] = useState(false);
  const [genieWidth, setGenieWidth] = useState(390);
  const [hasSelection, setHasSelection] = useState(false);
  const [genieQueue, setGenieQueue] = useState<{ id: string; prompt: string; mode?: GenieMode } | null>(null);

  const editor = useRef<EditorHandle>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const runsRef = useRef(runs);
  runsRef.current = runs;
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const activeTab = tabs.find((t) => t.path === active);
  const run = active ? runs[active] : undefined;
  const warehouse = warehouses.find((w) => w.id === warehouseId);

  // ---------- Loading ----------

  const loadWarehouses = useCallback(async () => {
    try {
      const list = (await SQLService.ListWarehouses(profile)) ?? [];
      setWarehouses(list);
      setWarehouseError("");
      return list;
    } catch (e) {
      setWarehouseError(errorText(e));
      return [];
    }
  }, [profile]);

  const loadHistory = useCallback(() => {
    SQLService.History(profile)
      .then((h) => setHistory(h ?? []))
      .catch(() => {});
  }, [profile]);

  const loadTags = useCallback(() => {
    SQLService.AllQueryTags(profile)
      .then((t) => setAllTags(t ?? []))
      .catch(() => {});
  }, [profile]);

  const loadFiles = useCallback(
    (q = searchQuery, tags = selectedTags) => {
      SQLService.SearchQueryFiles(profile, q, tags)
        .then((f) => setFiles(f ?? []))
        .catch(() => {});
    },
    [profile, searchQuery, selectedTags],
  );

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const st = await SQLService.State(profile);
        if (!live) return;
        let open = (st.tabs ?? []).map(toTab);
        if (open.length === 0) {
          const t = await SQLService.NewQueryFile(profile);
          if (!live) return;
          open = [toTab(t)];
        }
        setDir(st.dir);
        setHasTrash(st.trash);
        setTabs(open);
        setActive(open.some((t) => t.path === st.activeTab) ? st.activeTab : open[0].path);
        const list = await loadWarehouses();
        if (!live) return;
        const saved = list.find((w) => w.id === st.warehouseId);
        setWarehouseId((saved ?? list[0])?.id ?? "");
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
  }, [profile, loadWarehouses, loadHistory, loadTags]);

  useEffect(() => {
    if (!props.visible) return;
    const t = setInterval(loadWarehouses, WAREHOUSE_REFRESH_MS);
    return () => clearInterval(t);
  }, [props.visible, loadWarehouses]);

  // Remember which tabs are open and which warehouse is chosen.
  const tabPaths = tabs.map((t) => t.path).join("\n");
  useEffect(() => {
    if (!loaded) return;
    SQLService.SaveState(profile, warehouseId, tabPaths ? tabPaths.split("\n") : [], active).catch(() => {});
  }, [loaded, profile, warehouseId, tabPaths, active]);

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
        const st = await SQLService.CheckFileChanged(tab.path, tab.hash);
        if (!st.changed || st.missing) return;
        const latest = tabsRef.current.find((t) => t.path === tab.path);
        if (!latest) return;
        const nextContent = st.content ?? "";
        const nextHash = st.hash ?? "";
        if (!latest.dirty) {
          editor.current?.replace(latest.path, nextContent);
          setTabs((ts) =>
            ts.map((t) => (t.path === latest.path ? { ...t, content: nextContent, hash: nextHash, dirty: false } : t)),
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
    const content = tab.content;
    try {
      await SQLService.WriteQueryFile(path, content);
      const st = await SQLService.CheckFileChanged(path, "").catch(() => null);
      const nextHash = st?.hash ?? tab.hash;
      setTabs((ts) =>
        ts.map((t) => (t.path === path && t.content === content ? { ...t, dirty: false, hash: nextHash } : t)),
      );
    } catch (e) {
      setNotice(`Could not save ${tab.name}: ${errorText(e)}`);
    }
  }, []);

  const onChange = useCallback(
    (path: string, content: string) => {
      setTabs((ts) =>
        ts.map((t) =>
          t.path === path
            ? { ...t, content, dirty: true, remote: t.remote && { ...t.remote, unsaved: true } }
            : t,
        ),
      );
      const old = timers.current.get(path);
      if (old) clearTimeout(old);
      timers.current.set(
        path,
        setTimeout(() => saveNow(path), SAVE_DELAY_MS),
      );
    },
    [saveNow],
  );

  // Write out anything unsaved when the view goes away.
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of tabsRef.current) {
        if (t.dirty) SQLService.WriteQueryFile(t.path, t.content).catch(() => {});
      }
      pending.forEach(clearTimeout);
      pending.clear();
    };
  }, []);

  // ---------- Tabs ----------

  const openPath = useCallback(
    async (path: string) => {
      if (tabsRef.current.some((t) => t.path === path)) {
        setActive(path);
        return;
      }
      try {
        const t = toTab(await SQLService.OpenQueryFileWithMeta(profile, path));
        setTabs((ts) => (ts.some((x) => x.path === t.path) ? ts : [...ts, t]));
        setActive(t.path);
      } catch (e) {
        setNotice(errorText(e));
      }
    },
    [profile],
  );

  useEffect(() => {
    if (loaded && props.openRequest) openPath(props.openRequest.path);
  }, [loaded, props.openRequest, openPath]);

  const openDraft = useCallback(async (sqlText:string) => {
    try {
      const t = await SQLService.NewQueryFile(profile);
      await SQLService.WriteQueryFile(t.file.path, sqlText);
      const opened = toTab(await SQLService.OpenQueryFileWithMeta(profile, t.file.path));
      setTabs((ts) => [...ts, opened]);
      setActive(opened.path);
    } catch (e) { setNotice(errorText(e)); }
  }, [profile]);
  const handledDraftRef = useRef("");
  useEffect(() => {
    if (!loaded || !props.draftQuery || handledDraftRef.current === props.draftQuery.id) return;
    handledDraftRef.current = props.draftQuery.id;
    openDraft(props.draftQuery.sql);
  }, [loaded, props.draftQuery, openDraft]);

  const newTab = async () => {
    try {
      const t = toTab(await SQLService.NewQueryFile(profile));
      setTabs((ts) => [...ts, t]);
      setActive(t.path);
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  // ---------- Workspace files ----------

  /** Opens a workspace file, or switches to its tab when it is already open. */
  const openRemote = async (remotePath: string) => {
    const open = tabsRef.current.find((t) => t.remote?.path === remotePath);
    if (open) {
      setActive(open.path);
      return;
    }
    try {
      const t = toTab(await SQLService.OpenFromWorkspace(profile, remotePath));
      setTabs((ts) => (ts.some((x) => x.path === t.path) ? ts : [...ts, t]));
      setActive(t.path);
      setNotice(t.remote?.unsaved ? `${t.name} has edits from earlier that are not saved to the workspace.` : "");
      setWsKey((n) => n + 1);
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  /** Moves a tab to a new file, keeping its editor state and last result. */
  const moveTab = (oldPath: string, t: Tab) => {
    // A tab already showing the new file is replaced; its content was just overwritten.
    if (oldPath !== t.path && tabsRef.current.some((x) => x.path === t.path)) editor.current?.forget(t.path);
    editor.current?.rename(oldPath, t.path);
    setTabs((ts) =>
      ts
        .filter((x) => x.path !== t.path || x.path === oldPath)
        .map((x) => (x.path === oldPath ? { ...x, path: t.path, name: t.name, hash: t.hash, tags: t.tags, remote: t.remote } : x)),
    );
    setRuns((rs) => {
      if (!rs[oldPath] || oldPath === t.path) return rs;
      const { [oldPath]: moved, ...others } = rs;
      return { ...others, [t.path]: moved };
    });
    setActive((a) => (a === oldPath ? t.path : a));
  };

  const setRemote = (path: string, remote: RemoteFile) =>
    setTabs((ts) => ts.map((t) => (t.path === path ? { ...t, remote } : t)));

  /** ⌘S: saves a workspace file back, or asks where to save a scratch query. */
  const saveToWorkspace = async (path: string, force = false) => {
    const tab = tabsRef.current.find((t) => t.path === path);
    if (!tab || pushing.includes(path)) return;
    await saveNow(path);
    if (!tab.remote) {
      setAsk({ kind: "save", path, name: suggestedName(tab.name) });
      return;
    }
    const content = tabsRef.current.find((t) => t.path === path)?.content;
    setPushing((p) => [...p, path]);
    try {
      const res = await SQLService.PushToWorkspace(profile, path, force);
      if (res.status === "saved" && res.remote) {
        // Edits typed while the upload ran are still unsaved.
        const latest = tabsRef.current.find((t) => t.path === path)?.content;
        setRemote(path, { ...res.remote, unsaved: latest !== content });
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

  /** Replaces a tab's text with the workspace version, discarding local edits. */
  const loadRemote = async (path: string) => {
    const timer = timers.current.get(path);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(path);
    }
    try {
      const t = toTab(await SQLService.ReloadFromWorkspace(profile, path));
      editor.current?.replace(path, t.content);
      setTabs((ts) => ts.map((x) => (x.path === path ? { ...x, content: t.content, hash: t.hash, dirty: false, remote: t.remote } : x)));
      setNotice("");
      setWsKey((n) => n + 1);
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  /** Deletes scratch files and closes their tabs without saving them again. */
  const deleteFiles = async (paths: string[]) => {
    for (const p of paths) {
      const timer = timers.current.get(p);
      if (timer) clearTimeout(timer);
      timers.current.delete(p);
    }
    try {
      const res = await SQLService.DeleteQueryFiles(profile, paths);
      const gone = new Set(res.deleted ?? []);
      if (gone.size > 0) {
        const list = tabsRef.current;
        const rest = list.filter((t) => !gone.has(t.path));
        // Drop the tabs now so nothing writes the files back.
        tabsRef.current = rest;
        setTabs(rest);
        gone.forEach((p) => editor.current?.forget(p));
        setRuns((rs) => Object.fromEntries(Object.entries(rs).filter(([k]) => !gone.has(k))));
        if (gone.has(active)) {
          const idx = list.findIndex((t) => t.path === active);
          const next = list.slice(idx + 1).find((t) => !gone.has(t.path)) ?? [...list.slice(0, idx)].reverse().find((t) => !gone.has(t.path));
          setActive(next?.path ?? "");
        }
      }
      const errors = res.errors ?? [];
      setNotice(errors.length ? `Could not delete ${errors.length === 1 ? "a file" : `${errors.length} files`}: ${errors.join("; ")}` : "");
    } catch (e) {
      setNotice(errorText(e));
    }
    loadFiles();
  };

  const saveRef = useRef(saveToWorkspace);
  saveRef.current = saveToWorkspace;
  useEffect(() => {
    if (!props.visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (inBook) return;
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
  }, [props.visible, active, genieDisabled, inBook]);

  const pickFile = async () => {
    try {
      const path = await SQLService.PickQueryFile();
      if (path) await openPath(path);
    } catch (e) {
      setNotice(errorText(e));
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
    } else if (closing && !closing.content.trim()) {
      // Remove untouched empty Untitled-N.sql drafts so they don't clutter the scratch folder.
      const pruned = await SQLService.PruneEmptyUntitled(profile, path).catch(() => false);
      if (pruned && side === "scratch") loadFiles();
    }
    const idx = list.findIndex((t) => t.path === path);
    const rest = list.filter((t) => t.path !== path);
    setTabs(rest);
    editor.current?.forget(path);
    if (externalChange?.path === path) setExternalChange(null);
    if (active === path) setActive((rest[idx] ?? rest[idx - 1])?.path ?? "");
  };

  const renameFile = async (path: string, newName: string) => {
    await saveNow(path);
    try {
      const f = await SQLService.RenameQueryFile(profile, path, newName);
      editor.current?.rename(path, f.path);
      setTabs((ts) => ts.map((t) => (t.path === path ? { ...t, path: f.path, name: f.name, tags: f.tags ?? t.tags } : t)));
      setRuns((rs) => {
        if (!rs[path]) return rs;
        const { [path]: moved, ...others } = rs;
        return { ...others, [f.path]: moved };
      });
      if (active === path) setActive(f.path);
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
      const saved = (await SQLService.SetQueryTags(profile, path, nextTags)) ?? [];
      setTabs((ts) => ts.map((t) => (t.path === path ? { ...t, tags: saved } : t)));
      loadTags();
      if (side === "scratch") loadFiles();
    } catch (e) {
      setNotice(errorText(e));
    }
  };

  // Files dropped on the window: open the .sql ones here.
  useEffect(() => {
    if (!props.visible) return;
    const off = Events.On("files-dropped", (ev: { data: unknown }) => {
      const paths = Array.isArray(ev.data) ? (ev.data as string[]) : [];
      const sqlFiles = paths.filter((p) => typeof p === "string" && p.toLowerCase().endsWith(".sql"));
      if (sqlFiles.length === 0) {
        if (paths.length) setNotice("Only .sql files can be opened in the scratchpad.");
        return;
      }
      sqlFiles.forEach((p) => openPath(p));
    });
    return () => off();
  }, [props.visible, openPath]);

  // ---------- Running ----------

  const execute = async (statement: string) => {
    const path = active;
    if (!path) return;
    await saveNow(path);
    const runId = crypto.randomUUID();
    const oldLayout = runsRef.current[path]?.layout;
    const origin = profile + " / " + (warehouse?.name || warehouseId);
    setRuns((rs) => ({ ...rs, [path]: { runId, statement, startedAt: Date.now(), origin } }));
    const currentTab = tabsRef.current.find((t) => t.path === path);
    let result: Result;
    try {
      result = await SQLService.RunQueryInFile(
        profile,
        warehouseId,
        warehouse?.name ?? "",
        path,
        currentTab?.name ?? "",
        statement,
        runId,
      );
    } catch (e) {
      result = { statementId: "", status: "FAILED", columns: [], rows: [], truncated: false, error: errorText(e), durationMs: 0 };
    }
    const compatible = oldLayout && oldLayout.schema === schemaKey(result.columns ?? []);
    const layout = compatible ? oldLayout : initialLayout(result.columns ?? []);
    if (result.status === "SUCCEEDED" && oldLayout && !compatible)
      setNotice("Result columns changed. Chart and grid settings were reset. Choose fields again.");
    // The tab may have been renamed while the query ran; find the run by its id.
    setRuns((rs) => {
      const key = Object.keys(rs).find((k) => rs[k].runId === runId);
      return key ? { ...rs, [key]: { ...rs[key], result, layout } } : rs;
    });
    loadHistory();
    loadWarehouses();
    const currentPath = Object.keys(runsRef.current).find((p) => runsRef.current[p].runId === runId) ?? path;
    const tab = tabsRef.current.find((t) => t.path === currentPath);
    if (tab) DesktopService.NotifyCompletion({
      id: runId, kind: "sql", profile, path: currentPath, name: tab.name,
      status: result.status === "SUCCEEDED" ? "finished" : result.status === "CANCELED" ? "cancelled" : "failed",
    }).catch(() => {});
  };

  const runQuery = () => {
    if (run && !run.result) return; // one statement at a time per tab
    const statement = editor.current?.runTarget() ?? "";
    if (!statement) {
      setNotice("There is no statement to run.");
      return;
    }
    if (!warehouseId) {
      setNotice("Choose a SQL warehouse first.");
      return;
    }
    setNotice("");
    const risk = classify(statement);
    if (isSqlBlocked(risk, sec)) {
      setNotice("This workspace is in read-only mode. Write and destructive statements are blocked.");
      return;
    }
    if (needsSqlConfirm(risk, sec)) {
      setAsk({ kind: "run", statement, risk });
    } else {
      execute(statement);
    }
  };

  const formatQuery = async () => {
    try {
      await editor.current?.format();
      setNotice("");
    } catch (e) {
      setNotice(`Could not format: ${errorText(e).split("\n")[0]}`);
    }
  };

  const exportCSV = async () => {
    const res = run?.result;
    if (!res || !activeTab) return;
    const csv = toCSV(res.columns ?? [], res.rows ?? []);
    const name = activeTab.name.replace(/\.sql$/i, "") + ".csv";
    try {
      const saved = await SQLService.SaveTextFile(name, csv);
      if (saved) setNotice(`Saved ${saved}`);
    } catch {
      // No native dialog (for example when running in a browser): download instead.
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  // ---------- Warehouses ----------

  const warehouseAction = async (kind: "start" | "stop", wh: Warehouse) => {
    try {
      if (kind === "start") await SQLService.StartWarehouse(profile, wh.id);
      else await SQLService.StopWarehouse(profile, wh.id);
      setNotice("");
    } catch (e) {
      setNotice(errorText(e));
    }
    await loadWarehouses();
  };

  const running = !!run && !run.result;
  const result = run?.result;
  const rowCount = result?.rows?.length ?? 0;
  const canStart = warehouse && (warehouse.state === "STOPPED" || warehouse.state === "STOPPING");
  const canStop = warehouse && (warehouse.state === "RUNNING" || warehouse.state === "STARTING");
  const lastError = result?.status === "FAILED" ? result.error : "";

  const getGenieContext = useCallback(
    async (mode: GenieMode): Promise<GenieRunContext> => {
      const tab = tabsRef.current.find((t) => t.path === active);
      if (tab && mode === "edit") {
        await saveNow(tab.path);
      }
      const latest = tabsRef.current.find((t) => t.path === active);
      const currentRun = active ? runsRef.current[active] : undefined;
      return {
        filePath: latest?.path ?? "",
        fileName: latest?.name ?? "",
        selection: editor.current?.selection() ?? "",
        activeContent: latest?.content ?? "",
        warehouseName: warehouse?.name ?? "",
        lastError: currentRun?.result?.status === "FAILED" ? currentRun.result.error : "",
      };
    },
    [active, saveNow, warehouse?.name],
  );

  const applyGenieFileUpdate = useCallback((filePath: string, newContent: string) => {
    const timer = timers.current.get(filePath);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(filePath);
    }
    editor.current?.replace(filePath, newContent);
    setTabs((ts) =>
      ts.map((t) =>
        t.path === filePath
          ? { ...t, content: newContent, dirty: false, remote: t.remote && { ...t.remote, unsaved: true } }
          : t,
      ),
    );
  }, []);

  const undoGenieFileUpdate = useCallback(
    async (filePath: string, previousContent: string) => {
      try {
        await SQLService.WriteQueryFile(filePath, previousContent);
        applyGenieFileUpdate(filePath, previousContent);
      } catch (e) {
        setNotice(`Could not undo Genie change: ${errorText(e)}`);
      }
    },
    [applyGenieFileUpdate],
  );

  const openNewTabWithSQL = useCallback(
    async (sqlText: string) => {
      try {
        const t = await SQLService.NewQueryFile(profile);
        await SQLService.WriteQueryFile(t.file.path, sqlText);
        const opened = toTab(await SQLService.OpenQueryFileWithMeta(profile, t.file.path));
        setTabs((ts) => [...ts, opened]);
        setActive(opened.path);
      } catch (e) {
        setNotice(errorText(e));
      }
    },
    [profile],
  );

  const genieBadges: GenieContextBadge[] = [];
  if (activeTab) genieBadges.push({ label: activeTab.name, title: activeTab.path });
  if (warehouse) genieBadges.push({ label: warehouse.name });
  if (hasSelection) genieBadges.push({ label: "Selection active" });
  if (lastError) genieBadges.push({ label: "Last error attached", tone: "err" });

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

  return (
    <div
      className={`sql${genieOpen ? " with-genie" : ""}`}
      style={
        {
          ["--side-width" as string]: `${sideWidth}px`,
          ...(genieOpen ? { ["--genie-width" as string]: `${genieWidth}px` } : {}),
        } as React.CSSProperties
      }
      data-file-drop-target
    >
      {book && enabled("A2") && enabled("A3") && <div className="workbook-host" hidden={!inBook}>
        <Workbook workspace={ws} warehouses={warehouses} seed={book} recent={recentBook} onClose={()=>{setRecentBook(undefined);setBook(undefined);setShowBook(false);}}/>
      </div>}
      <aside hidden={inBook} className="side" ref={sideRef} aria-label="Browser">
        <div
          className={`side-resizer${sideResizing ? " active" : ""}`}
          onMouseDown={startSideResize}
          title="Drag to resize sidebar"
        />
        <div className="side-tabs" role="tablist">
          {(Object.keys(SIDE_LABELS) as Side[]).map((s) => (
            <button key={s} role="tab" aria-selected={side === s} onClick={() => setSide(s)}>
              {SIDE_LABELS[s]}
            </button>
          ))}
        </div>
        <CatalogTree
          onSearchAll={props.onSearchAll}
          profile={profile}
          authEpoch={props.authEpoch}
          includeVolumes={props.includeVolumes}
          visibility={ws.meta.visibility}
          hidden={side !== "catalog"}
          onInsert={(item) => {
            const snip = catalogSnippet(item, "sql");
            editor.current?.insert(snip.text, snip.block);
          }}
          onOpenVolume={props.onOpenVolume}
        />
        {side === "workspace" && (
          <>
            <PlaceBanner kind="workspace" title="Workspace" detail={shortHost(ws.profile.host)}>
              Files stored in Databricks. Edits stay on this computer until you save with {SAVE_KEYS}.
            </PlaceBanner>
            <WorkspacePanel profile={profile} reloadKey={wsKey} current={activeTab?.remote?.path} onOpen={openRemote} />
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
              Local drafts on this computer, saved as you type. Not in Databricks until you publish one to the workspace.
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
                ext=".sql"
              />
              <div className="scratch-foot">
                <button className="link" onClick={pickFile}>
                  Open a .sql file from elsewhere…
                </button>
              </div>
            </div>
          </>
        )}
        {side === "history" && (
          <HistoryPanel
            entries={history}
            currentFilePath={activeTab?.path}
            onInsert={(stmt) => editor.current?.insert(stmt)}
            onOpenNewTab={openNewTabWithSQL}
            onOpenFile={openPath}
          />
        )}
      </aside>

      <section className="work" hidden={inBook}>
        <div className="tabstrip" role="tablist" aria-label="Open queries">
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
                    // Preselect the name without its extension, ready to overtype.
                    const dot = e.target.value.toLowerCase().lastIndexOf(".sql");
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
                  <span className="qtab-label">{t.name}</span>
                  {t.remote?.unsaved ? (
                    <span
                      className="unsaved remote"
                      title={`Not saved to the workspace. ${SAVE_KEYS} saves it.`}
                      aria-label="not saved to the workspace"
                    >
                      {" "}
                      ●
                    </span>
                  ) : (
                    t.dirty && (
                      <span className="unsaved" title="Saving…" aria-label="unsaved changes">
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
          {enabled("A2") && enabled("A3") && <button className="btn small" onClick={()=>{if(!book)setBook({sql:""});setShowBook(true);}}>{book?"Resume workbook":"Workbooks"}</button>}
          <button className="qtab-add" onClick={newTab} aria-label="New query" title="New query">
            ＋
          </button>
        </div>

        <div className="toolbar">
          <button className="btn primary" onClick={runQuery} disabled={!activeTab || running}>
            Run <span className="keys">{RUN_KEYS}</span>
          </button>
          {running && (
            <button className="btn" onClick={() => SQLService.CancelQuery(run!.runId)}>
              Cancel
            </button>
          )}
          <button
            className="btn"
            onClick={formatQuery}
            disabled={!activeTab}
            title="Format the selection, or the whole query when nothing is selected"
          >
            Format <span className="keys">{FORMAT_KEYS}</span>
          </button>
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
                title="Publish this scratchpad as a file in the Databricks workspace"
              >
                Publish… <span className="keys">{SAVE_KEYS}</span>
              </button>
              <button
                className="btn"
                onClick={() => activeTab && setAsk({ kind: "convert-local", path: activeTab.path, name: activeTab.name })}
                disabled={!activeTab}
                title="Save or move this scratchpad into a permanent local project folder"
              >
                To project…
              </button>
            </>
          )}
          <span className="toolbar-gap" />
          <label className="muted" htmlFor="wh-select">
            Warehouse
          </label>
          <select
            id="wh-select"
            aria-label="Warehouse"
            className="input select"
            value={warehouseId}
            onChange={(e) => setWarehouseId(e.target.value)}
            disabled={warehouses.length === 0}
          >
            {warehouses.length === 0 && <option value="">{warehouseError ? "Unavailable" : "None found"}</option>}
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
                {w.size ? ` (${w.size})` : ""}
              </option>
            ))}
          </select>
          {warehouse && (
            <span className={warehouse.state === "RUNNING" ? "badge warn" : "badge"}>{stateLabel(warehouse.state)}</span>
          )}
          {ws.meta.execution?.defaultCatalog && (
            <span
              className="ws-attr-chip mono"
              title="Default SQL catalog/schema context for this workspace"
            >
              {ws.meta.execution.defaultCatalog}
              {ws.meta.execution.defaultSchema ? `.${ws.meta.execution.defaultSchema}` : ""}
            </span>
          )}
          {canStart && (
            <button
              className="btn small"
              onClick={() => (sec.confirmComputeStart ? setAsk({ kind: "start", wh: warehouse }) : warehouseAction("start", warehouse))}
            >
              Start
            </button>
          )}
          {canStop && (
            <button className="btn small" onClick={() => setAsk({ kind: "stop", wh: warehouse })}>
              Stop
            </button>
          )}
          {activeTab && props.onGraduateFile && (
            <button
              className="btn small"
              title="Graduate this query into a Databricks Asset Bundle project for Git & Dev/Test/Prod deployment"
              onClick={() =>
                props.onGraduateFile?.({
                  path: activeTab.path,
                  name: activeTab.name,
                  kind: "sql",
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
                  editor.current?.replace(ext.path, ext.content);
                  setTabs((ts) =>
                    ts.map((t) => (t.path === ext.path ? { ...t, content: ext.content, hash: ext.hash, dirty: false } : t)),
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

        {(notice || warehouseError) && (
          <div className="sql-notice" role="status">
            <span>{notice || warehouseError}</span>
            {notice && (
              <button className="link" onClick={() => setNotice("")}>
                Dismiss
              </button>
            )}
          </div>
        )}

        <div className="editor-pane">
          {activeTab ? (
            <Editor
              completion={{ workspace: ws, authEpoch: props.authEpoch }}
              ref={editor}
              docKey={activeTab.path}
              initial={activeTab.content}
              onChange={onChange}
              onSelectionChange={setHasSelection}
              onRun={runQuery}
              onFormat={formatQuery}
            />
          ) : (
            <div className="empty">
              {loaded ? (
                <>
                  No query is open.{" "}
                  <button className="link" onClick={newTab}>
                    New query
                  </button>
                </>
              ) : (
                "Loading…"
              )}
            </div>
          )}
        </div>

        <div className="results-pane" aria-live="polite">
          {!run && (
            <div className="empty">
              Run a statement with {RUN_KEYS}. With nothing selected, the statement under the cursor runs.
            </div>
          )}
          {running && (
            <div className="result-status">
              <span className="spinner" aria-hidden="true" />
              <span>
                Running for <Elapsed since={run!.startedAt} />
              </span>
              <span className="muted mono stmt">{run!.statement}</span>
            </div>
          )}
          {result?.status === "FAILED" && (
            <div className="result-error" role="alert">
              <div className="result-error-head">
                <strong>The statement failed</strong>
                {!genieDisabled && (
                  <button
                    className="btn small"
                    onClick={() => {
                      setGenieOpen(true);
                      setGenieQueue({
                        id: crypto.randomUUID(),
                        prompt: "Fix the SQL error from the most recent run and explain what caused it.",
                      });
                    }}
                  >
                    Fix with Genie
                  </button>
                )}
              </div>
              <pre>{result.error}</pre>
            </div>
          )}
          {result?.status === "CANCELED" && <div className="empty">The statement was cancelled.</div>}
          {result?.status === "SUCCEEDED" && run?.layout && result.columns?.length && enabled("A2") ?
            <ExploreResult key={run.runId} result={result} layout={run.layout} origin={run.origin}
              name={activeTab?.name ?? "result"} statement={run.statement} startedAt={run.startedAt}
              onWorkbook={enabled("A3") && !book ? ()=>{setBook({sql:run.statement,result,layout:run.layout,origin:run.origin,at:run.startedAt});setShowBook(true);} : undefined}
              onDraft={openDraft}
              onChange={layout => setRuns(rs => ({...rs,[active]:{...rs[active],layout}}))} />
          : result?.status === "SUCCEEDED" && (
            <>
              <div className="result-status">
                {(result.columns?.length ?? 0) > 0 ? (
                  <span>
                    <strong>{rowCount.toLocaleString()}</strong> {rowCount === 1 ? "row" : "rows"} ·{" "}
                    {seconds(result.durationMs)}
                  </span>
                ) : (
                  <span>
                    <strong>Succeeded</strong> · {seconds(result.durationMs)}
                  </span>
                )}
                {result.truncated && (
                  <span className="badge warn">Showing the first {rowCount.toLocaleString()} rows</span>
                )}
                <span className="toolbar-gap" />
                {(result.columns?.length ?? 0) > 0 && (
                  <button className="btn small" onClick={exportCSV}>
                    Export CSV
                  </button>
                )}
              </div>
              {(result.columns?.length ?? 0) > 0 ? (
                <ResultsGrid columns={result.columns ?? []} rows={result.rows ?? []} />
              ) : (
                <div className="empty">The statement returned no result set.</div>
              )}
            </>
          )}
        </div>
      </section>

      {genieOpen && !genieDisabled && !inBook && (
        <GeniePanel
          surface="sql"
          profile={profile}
          workspaceName={displayName(ws)}
          isProd={sec.isStrictOrProd}
          readOnly={sec.readOnly || sec.genieMode === "ask"}
          defaultMode={sec.genieMode === "edit" ? "edit" : "ask"}
          docKey={activeTab?.path ?? ""}
          fileName={activeTab?.name ?? ""}
          contextBadges={genieBadges}
          hasError={!!lastError}
          hasSelection={hasSelection}
          hasContent={!!activeTab?.content.trim()}
          queuedPrompt={genieQueue}
          getContext={getGenieContext}
          onFileUpdated={applyGenieFileUpdate}
          onUndoFileEdit={undoGenieFileUpdate}
          onInsertCode={(_lang, code) => editor.current?.insert(code)}
          onReplaceCode={(_lang, code) => editor.current?.replaceSelectionOrAll(code)}
          onOpenNewTab={openNewTabWithSQL}
          onClose={() => setGenieOpen(false)}
          onWidthChange={setGenieWidth}
        />
      )}

      {ask?.kind === "run" && (
        <ConfirmDialog
          title={ask.risk === "destructive" ? "Run this destructive statement?" : "Run this data-changing statement?"}
          confirmLabel="Run statement"
          danger
          requireText={requiresTypedConfirmation(ask.risk, sec) ? ws.profile.name : undefined}
          onClose={() => setAsk(null)}
          onConfirm={() => {
            const s = ask.statement;
            setAsk(null);
            execute(s);
          }}
        >
          <p>
            {ask.risk === "destructive"
              ? "This statement removes or replaces data or objects"
              : "This statement changes data or objects"}{" "}
            in <strong>{displayName(ws)}</strong>
            {ws.meta.prod ? ", a production workspace." : "."}
          </p>
          <pre className="confirm-sql">{ask.statement}</pre>
        </ConfirmDialog>
      )}
      {ask?.kind === "stop" && (
        <ConfirmDialog
          title={`Stop ${ask.wh.name}?`}
          confirmLabel="Stop warehouse"
          danger
          requireText={sec.confirmDestructive === "type-name" ? ws.profile.name : undefined}
          onClose={() => setAsk(null)}
          onConfirm={() => {
            const wh = ask.wh;
            setAsk(null);
            warehouseAction("stop", wh);
          }}
        >
          <p>
            Stopping the warehouse ends every query running on it, including other people's, in{" "}
            <strong>{displayName(ws)}</strong>.
          </p>
        </ConfirmDialog>
      )}
      {ask?.kind === "save" && (
        <SaveToWorkspaceDialog
          profile={profile}
          defaultName={ask.name}
          onClose={() => setAsk(null)}
          onSave={async (folder, name, opts) => {
            const t = await SQLService.SaveToWorkspace(profile, ask.path, folder, name, opts.keepLocal);
            const oldPath = ask.path;
            setAsk(null);
            if (opts.keepLocal) {
              const published = toTab(t);
              setTabs((ts) => (ts.some((x) => x.path === published.path) ? ts : [...ts, published]));
              setActive(published.path);
              setNotice(`Published a copy to ${published.remote?.path ?? folder}. Your local scratchpad was kept.`);
            } else {
              moveTab(oldPath, toTab(t));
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
          onClose={() => setAsk(null)}
          onConvert={async (opts) => {
            const oldPath = ask.path;
            await saveNow(oldPath);
            const t = await SQLService.ConvertToLocalFile(profile, oldPath, opts.keepCopy);
            setAsk(null);
            if (!t?.file?.path) return;
            const converted = toTab(t);
            if (opts.keepCopy) {
              setTabs((ts) => (ts.some((x) => x.path === converted.path) ? ts : [...ts, converted]));
              setActive(converted.path);
              setNotice(`Copied to ${converted.path}. Your scratchpad was kept.`);
            } else {
              moveTab(oldPath, converted);
              setNotice(`Moved to ${converted.path}`);
            }
            loadTags();
            if (side === "scratch") loadFiles();
          }}
        />
      )}
      {ask?.kind === "conflict" && (
        <ConflictDialog
          name={tabs.find((t) => t.path === ask.path)?.name ?? ""}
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
            This replaces the query with the version saved in the workspace,{" "}
            <span className="mono">{tabs.find((t) => t.path === ask.path)?.remote?.path}</span>. You can undo it in the
            editor until you close the tab.
          </p>
        </ConfirmDialog>
      )}
      {ask?.kind === "delete" && (
        <DeleteDialog
          paths={ask.paths}
          names={ask.paths.map((p) => files.find((f) => f.path === p)?.name ?? p.split(/[\\/]/).pop() ?? p)}
          open={tabs.filter((t) => ask.paths.includes(t.path)).length}
          trash={hasTrash}
          onClose={() => setAsk(null)}
          onConfirm={() => {
            const paths = ask.paths;
            setAsk(null);
            deleteFiles(paths);
          }}
        />
      )}
      {ask?.kind === "start" && (
        <ConfirmDialog
          title={`Start ${ask.wh.name}?`}
          confirmLabel="Start warehouse"
          onClose={() => setAsk(null)}
          onConfirm={() => {
            const wh = ask.wh;
            setAsk(null);
            warehouseAction("start", wh);
          }}
        >
          <p>
            A running warehouse is billed until it stops. This starts it in <strong>{displayName(ws)}</strong>, a
            production workspace.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

export function DeleteDialog(props: {
  paths: string[];
  names: string[];
  /** How many of the files are open in tabs. */
  open: number;
  trash: boolean;
  /** Plural noun for several files, such as "scratch notebooks". */
  plural?: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const n = props.paths.length;
  const what = n === 1 ? props.names[0] : `${n} ${props.plural ?? "scratch files"}`;
  const shown = props.names.slice(0, 8);
  return (
    <ConfirmDialog
      title={props.trash ? `Move ${what} to the Trash?` : `Delete ${what}?`}
      confirmLabel={props.trash ? "Move to Trash" : "Delete"}
      danger
      onClose={props.onClose}
      onConfirm={props.onConfirm}
    >
      {n > 1 && (
        <ul className="delete-list mono">
          {shown.map((name, i) => (
            <li key={props.paths[i]}>{name}</li>
          ))}
          {n > shown.length && <li className="muted">and {n - shown.length} more</li>}
        </ul>
      )}
      <p>
        {props.trash ? `You can restore ${n === 1 ? "it" : "them"} from the Trash.` : "This cannot be undone."}{" "}
        {props.open > 0 &&
          (props.open === n && n === 1 ? "Its tab will close." : `${props.open} open ${props.open === 1 ? "tab" : "tabs"} will close.`)}
      </p>
    </ConfirmDialog>
  );
}
