import { enabled } from "../shared/features";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Events } from "@wailsio/runtime";
import {
  VolumeService,
  type LocalUploadPlan,
  type TransferProgress,
  type VolumeEntry,
  type VolumeItemRef,
  type VolumeSummary,
  type Workspace,
} from "../../bindings/dbx-desktop";
import { ConfirmDialog } from "../dialogs";
import { errorText, openExternal, relativeTime } from "../lib";
import { useCatalogVisiblePrefs } from "../sql/catalogStore";
import { effectiveSecurity } from "../workspaces/model";
import "./volumes.css";
import { VolIcon } from "./Icons";
import {
  databricksVolumeUrl,
  fileKindInfo,
  formatBytes,
  normalizeVolumeInput,
  parseVolumePath,
  sortEntries,
  volumeCrumbs,
  type SortColumn,
  type SortDir,
} from "./paths";
import { PreviewPane } from "./PreviewPane";
import { TransferBar } from "./TransferBar";
import { MoveCopyDialog, NewFolderDialog, RenameDialog, UploadConflictDialog } from "./VolumeDialogs";
import { VolumeSidebar } from "./VolumeSidebar";
import { parseVolumeDropEvent, readActiveDropHover, volumeDropAttrs, type VolumeDropHover } from "./drop";

const isMac = navigator.userAgent.includes("Mac");

type Clipboard = {
  mode: "copy" | "cut";
  items: VolumeItemRef[];
};

type ContextMenuState = {
  x: number;
  y: number;
  target: VolumeEntry | null;
};

type ModalState =
  | { kind: "new-folder" }
  | { kind: "rename"; entry: VolumeEntry }
  | { kind: "move-copy"; mode: "move" | "copy"; items: VolumeEntry[] }
  | { kind: "delete"; items: VolumeEntry[] }
  | { kind: "upload-conflict"; destDir: string; localPaths: string[]; plan: LocalUploadPlan }
  | { kind: "prod-upload"; destDir: string; localPaths: string[]; plan: LocalUploadPlan }
  | { kind: "prod-save"; name: string; run: () => Promise<void> }
  | null;

export function VolumesView(props: {
  workspace: Workspace;
  visible: boolean;
  authEpoch?: number;
  openPath?: { id: string; path: string } | null;
  onOpenInSQL: (sql: string, nameHint: string) => void;
  onImport?: (path: string) => void;
}) {
  const ws = props.workspace;
  const profile = ws.profile.name;
  const sec = effectiveSecurity(ws.meta);
  const isProd = sec.confirmWrites || ws.meta.prod;
  const isReadOnly = sec.readOnly;
  const storeVisibleCatalogs = useCatalogVisiblePrefs(profile, props.authEpoch ?? 0);

  const [ready, setReady] = useState(false);
  const [defaultVolume, setDefaultVolume] = useState("");
  const [bookmarks, setBookmarks] = useState<string[]>([]);
  const [stateVisibleCatalogs, setStateVisibleCatalogs] = useState<string[]>([]);
  const visibleCatalogs = storeVisibleCatalogs ?? stateVisibleCatalogs;
  const openPathRef = useRef(props.openPath);
  openPathRef.current = props.openPath;
  const handledOpenPathRef = useRef("");

  // Keep defaultVolume in sync if the user edits workspace metadata while Volumes is mounted.
  useEffect(() => {
    setDefaultVolume(normalizeVolumeInput(ws.meta.defaultVolume || ""));
  }, [ws.meta.defaultVolume]);

  // Navigation history
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const currentPath = histIdx >= 0 ? history[histIdx] : "";
  const currentParsed = useMemo(() => parseVolumePath(currentPath), [currentPath]);

  const [volumeInfo, setVolumeInfo] = useState<VolumeSummary | null>(null);
  const [entries, setEntries] = useState<VolumeEntry[]>([]);
  const [loadingDir, setLoadingDir] = useState(false);
  const [dirError, setDirError] = useState("");
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);

  // Selection, sorting, filtering
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [anchorPath, setAnchorPath] = useState("");
  const [sortBy, setSortBy] = useState<SortColumn>("name");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [filter, setFilter] = useState("");

  // UI chrome
  const [previewOpen, setPreviewOpen] = useState(false);
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [copiedPath, setCopiedPath] = useState(false);
  const [clipboard, setClipboard] = useState<Clipboard | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [transfers, setTransfers] = useState<TransferProgress[]>([]);
  const [nativeDropHover, setNativeDropHover] = useState<VolumeDropHover | null>(null);
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);

  const layoutRef = useRef<HTMLDivElement>(null);
  const modalRef = useRef<ModalState>(null);
  modalRef.current = modal;
  const internalDragRef = useRef<VolumeItemRef[] | null>(null);
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  const pathInputRef = useRef<HTMLInputElement>(null);
  const listWrapRef = useRef<HTMLDivElement>(null);

  const persistPrefs = useCallback(
    (nextPath: string, nextBookmarks: string[]) => {
      VolumeService.SavePrefs(profile, { lastPath: nextPath, bookmarks: nextBookmarks }).catch(() => {});
    },
    [profile],
  );

  // Initial load of workspace volume state (last path, bookmarks, default volume).
  useEffect(() => {
    let live = true;
    VolumeService.State(profile)
      .then((st) => {
        if (!live) return;
        const marks = st.bookmarks ?? [];
        const defVol = st.defaultVolume || "";
        setBookmarks(marks);
        setDefaultVolume(defVol);
        setStateVisibleCatalogs(st.catalogPrefs?.visible ?? []);
        const requested = openPathRef.current;
        const requestedClean = requested ? normalizeVolumeInput(requested.path) : "";
        const start = requestedClean || st.lastPath || defVol || marks[0] || "";
        if (requested && requestedClean) {
          handledOpenPathRef.current = requested.id;
          persistPrefs(requestedClean, marks);
        }
        if (start) {
          setHistory([start]);
          setHistIdx(0);
        }
        setReady(true);
      })
      .catch((e) => {
        if (live) {
          setNotice({ text: errorText(e), error: true });
          setReady(true);
        }
      });
    return () => {
      live = false;
    };
  }, [profile]);

  // Listen to backend transfer progress events for this workspace, coalescing
  // rapid progress chunks into one state update per animation frame.
  useEffect(() => {
    const pending = new Map<string, TransferProgress>();
    let rafId = 0;
    const flush = () => {
      rafId = 0;
      if (pending.size === 0) return;
      const updates = Array.from(pending.values());
      pending.clear();
      setTransfers((prev) => {
        let next = prev;
        for (const p of updates) {
          const idx = next.findIndex((x) => x.id === p.id);
          if (idx === -1) {
            next = [...next.slice(-4), p];
          } else {
            if (next === prev) next = [...prev];
            next[idx] = p;
          }
        }
        return next;
      });
    };
    const off = Events.On("volume-transfer", (ev: { data: unknown }) => {
      const p = ev.data as TransferProgress | undefined;
      if (!p || !p.id || p.profile !== profile) return;
      pending.set(p.id, p);
      if (p.status !== "running") {
        if (rafId) cancelAnimationFrame(rafId);
        flush();
      } else if (!rafId) {
        rafId = requestAnimationFrame(flush);
      }
    });
    return () => {
      off();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [profile]);

  const loadDirectory = useCallback(
    async (dirPath: string) => {
      if (!dirPath) {
        setEntries([]);
        setDirError("");
        return;
      }
      setLoadingDir(true);
      setDirError("");
      try {
        const list = (await VolumeService.ListDir(profile, dirPath)) ?? [];
        if (currentPathRef.current === dirPath) {
          setEntries(list);
          setSelectedPaths((prev) => {
            const valid = new Set(list.map((x) => x.path));
            const kept = new Set([...prev].filter((p) => valid.has(p)));
            return kept.size === prev.size ? prev : kept;
          });
        }
      } catch (e) {
        if (currentPathRef.current === dirPath) {
          setEntries([]);
          setDirError(errorText(e));
        }
      } finally {
        if (currentPathRef.current === dirPath) setLoadingDir(false);
      }
    },
    [profile],
  );

  // Load directory contents whenever currentPath changes.
  useEffect(() => {
    if (!currentPath) return;
    setSelectedPaths(new Set());
    setAnchorPath("");
    setFilter("");
    loadDirectory(currentPath);
  }, [currentPath, loadDirectory]);

  // Fetch volume metadata whenever the active volume changes.
  useEffect(() => {
    if (!currentParsed) {
      setVolumeInfo(null);
      return;
    }
    if (volumeInfo?.rootPath === currentParsed.volumeRoot) return;
    let live = true;
    VolumeService.GetVolume(profile, currentParsed.catalog, currentParsed.schema, currentParsed.volume)
      .then((info) => live && setVolumeInfo(info))
      .catch(() => live && setVolumeInfo(null));
    return () => {
      live = false;
    };
  }, [profile, currentParsed?.volumeRoot]);

  const navigate = useCallback(
    (rawPath: string, knownVolume?: VolumeSummary) => {
      const clean = normalizeVolumeInput(rawPath);
      if (!clean) {
        setNotice({ text: "Enter a valid path like /Volumes/catalog/schema/volume.", error: true });
        return;
      }
      if (knownVolume) setVolumeInfo(knownVolume);
      setMenu(null);
      setEditingPath(false);
      setNotice(null);
      if (clean === currentPathRef.current) {
        loadDirectory(clean);
        return;
      }
      setHistory((prev) => {
        const next = prev.slice(0, histIdx + 1);
        next.push(clean);
        return next;
      });
      setHistIdx((i) => i + 1);
      persistPrefs(clean, bookmarks);
    },
    [histIdx, bookmarks, persistPrefs, loadDirectory],
  );

  // Navigate when opened from the Unity Catalog tree in SQL or Notebooks.
  useEffect(() => {
    if (!ready || !props.openPath || handledOpenPathRef.current === props.openPath.id) return;
    handledOpenPathRef.current = props.openPath.id;
    navigate(props.openPath.path);
  }, [ready, props.openPath, navigate]);

  const goBack = useCallback(() => {
    if (histIdx <= 0) return;
    const nextIdx = histIdx - 1;
    setHistIdx(nextIdx);
    persistPrefs(history[nextIdx], bookmarks);
  }, [histIdx, history, bookmarks, persistPrefs]);

  const goForward = useCallback(() => {
    if (histIdx < 0 || histIdx >= history.length - 1) return;
    const nextIdx = histIdx + 1;
    setHistIdx(nextIdx);
    persistPrefs(history[nextIdx], bookmarks);
  }, [histIdx, history, bookmarks, persistPrefs]);

  const goUp = useCallback(() => {
    if (currentParsed?.parent) navigate(currentParsed.parent);
  }, [currentParsed, navigate]);

  const toggleBookmark = useCallback(
    (rawPath: string) => {
      const clean = normalizeVolumeInput(rawPath);
      if (!clean) return;
      setBookmarks((prev) => {
        const next = prev.includes(clean) ? prev.filter((x) => x !== clean) : [...prev, clean];
        persistPrefs(currentPathRef.current, next);
        return next;
      });
    },
    [persistPrefs],
  );

  const visibleEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const filtered = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries;
    return sortEntries(filtered, sortBy, sortDir);
  }, [entries, filter, sortBy, sortDir]);

  const selectedEntries = useMemo(
    () => visibleEntries.filter((e) => selectedPaths.has(e.path)),
    [visibleEntries, selectedPaths],
  );

  const toggleSort = (col: SortColumn) => {
    if (sortBy === col) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortBy(col);
      setSortDir(col === "modified" || col === "size" ? "desc" : "asc");
    }
  };

  const flashNotice = useCallback((text: string, error = false) => {
    setNotice({ text, error });
  }, []);

  const copyPath = useCallback(
    async (p: string) => {
      try {
        await navigator.clipboard.writeText(p);
        if (p === currentPathRef.current) {
          setCopiedPath(true);
          setTimeout(() => setCopiedPath(false), 1400);
        } else {
          flashNotice(`Copied ${p}`);
        }
      } catch {
        flashNotice("Could not access the clipboard.", true);
      }
    },
    [flashNotice],
  );

  // ---------- Upload flow (drag-and-drop & file/folder pickers) ----------

  const runUpload = useCallback(
    async (destDir: string, localPaths: string[], overwrite: boolean) => {
      const id = crypto.randomUUID();
      try {
        const res = await VolumeService.UploadPaths(profile, destDir, localPaths, overwrite, id);
        if (currentPathRef.current === destDir) loadDirectory(destDir);
        if (res.errors?.length) {
          flashNotice(`Upload finished with ${res.errors.length} error(s): ${res.errors[0]}`, true);
        } else if (res.cancelled) {
          flashNotice("Upload cancelled.");
        } else {
          const parts: string[] = [];
          if (res.filesDone > 0) parts.push(`Uploaded ${res.filesDone} ${res.filesDone === 1 ? "file" : "files"}`);
          if (res.skipped > 0) parts.push(`skipped ${res.skipped} existing`);
          const destSuffix = destDir !== currentPathRef.current ? ` to ${destDir}` : "";
          if (parts.length) flashNotice(`${parts.join(", ")}${destSuffix}.`);
          else flashNotice(`Upload complete${destSuffix}.`);
        }
      } catch (e) {
        flashNotice(errorText(e), true);
      }
    },
    [profile, loadDirectory, flashNotice],
  );

  const startUpload = useCallback(
    async (localPaths: string[], destDir = currentPathRef.current) => {
      if (isReadOnly) {
        flashNotice("This workspace is in read-only mode. Uploads are disabled.", true);
        return;
      }
      if (!destDir) {
        flashNotice("Open a volume first before uploading files.", true);
        return;
      }
      if (localPaths.length === 0) return;
      try {
        const plan = await VolumeService.InspectLocalPaths(profile, destDir, localPaths);
        if (plan.fileCount === 0 && plan.folderCount === 0) {
          flashNotice("No uploadable files found in selection.");
          return;
        }
        if ((plan.conflicts ?? []).length > 0) {
          setModal({ kind: "upload-conflict", destDir, localPaths, plan });
          return;
        }
        if (isProd) {
          setModal({ kind: "prod-upload", destDir, localPaths, plan });
          return;
        }
        await runUpload(destDir, localPaths, true);
      } catch (e) {
        flashNotice(errorText(e), true);
      }
    },
    [profile, isProd, isReadOnly, runUpload, flashNotice],
  );

  const pickUploadFiles = async () => {
    try {
      const paths = await VolumeService.PickLocalFiles();
      if (paths?.length) await startUpload(paths);
    } catch (e) {
      flashNotice(errorText(e), true);
    }
  };

  const pickUploadFolder = async () => {
    try {
      const folder = await VolumeService.PickLocalFolder("Upload folder to volume");
      if (folder) await startUpload([folder]);
    } catch (e) {
      flashNotice(errorText(e), true);
    }
  };

  // Native OS file/folder drops via Wails window event (with target metadata).
  useEffect(() => {
    if (!props.visible) return;
    const off = Events.On("volume-files-dropped", (ev: { data: unknown }) => {
      setNativeDropHover(null);
      setDropTargetPath(null);
      if (modalRef.current) return;
      const parsed = parseVolumeDropEvent(ev.data, profile, currentPathRef.current);
      if (!parsed) return;
      startUpload(parsed.files, parsed.destDir);
    });
    return () => off();
  }, [props.visible, profile, startUpload]);

  // Track Wails `.file-drop-target-active` class mutations so OS drag-over
  // feedback works identically across macOS, Linux, and Windows.
  useEffect(() => {
    if (!props.visible) {
      setNativeDropHover(null);
      return;
    }
    const root = layoutRef.current;
    if (!root) return;

    const syncHover = () => {
      const next = readActiveDropHover(root);
      setNativeDropHover((prev) => {
        if (!prev && !next) return prev;
        if (prev && next && prev.dest === next.dest && prev.kind === next.kind) return prev;
        return next;
      });
    };

    const clearStale = () => {
      root.classList.remove("file-drop-target-active");
      root.querySelectorAll(".file-drop-target-active").forEach((el) => el.classList.remove("file-drop-target-active"));
      setNativeDropHover(null);
    };

    const observer = new MutationObserver(syncHover);
    observer.observe(root, { subtree: true, attributes: true, attributeFilter: ["class"] });

    // Defensive cleanup when an OS drag leaves the window on WebView2 (Windows)
    // or the window loses focus mid-drag.
    const onWindowDragLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) clearStale();
    };
    window.addEventListener("dragleave", onWindowDragLeave);
    window.addEventListener("drop", clearStale);
    window.addEventListener("blur", clearStale);

    return () => {
      observer.disconnect();
      window.removeEventListener("dragleave", onWindowDragLeave);
      window.removeEventListener("drop", clearStale);
      window.removeEventListener("blur", clearStale);
    };
  }, [props.visible]);

  // ---------- Download & Open locally ----------

  const downloadEntries = useCallback(
    async (items: VolumeEntry[]) => {
      if (items.length === 0) return;
      const id = crypto.randomUUID();
      try {
        if (items.length === 1 && !items[0].isDir) {
          const savePath = await VolumeService.PickSaveFile(items[0].name);
          if (!savePath) return;
          const res = await VolumeService.DownloadFile(profile, items[0].path, savePath, id);
          if (res.cancelled) flashNotice("Download cancelled.");
          else flashNotice(`Downloaded ${items[0].name}.`);
          return;
        }
        const destDir = await VolumeService.PickLocalFolder("Choose download folder");
        if (!destDir) return;
        const refs: VolumeItemRef[] = items.map((x) => ({ path: x.path, isDir: x.isDir }));
        const res = await VolumeService.DownloadItemsToDir(profile, refs, destDir, id);
        if (res.errors?.length) flashNotice(`Download completed with errors: ${res.errors[0]}`, true);
        else if (res.cancelled) flashNotice("Download cancelled.");
        else flashNotice(`Downloaded ${res.filesDone} ${res.filesDone === 1 ? "file" : "files"}.`);
      } catch (e) {
        flashNotice(errorText(e), true);
      }
    },
    [profile, flashNotice],
  );

  const openLocally = useCallback(
    async (entry: VolumeEntry) => {
      if (entry.isDir) return;
      const id = crypto.randomUUID();
      try {
        await VolumeService.OpenLocally(profile, entry.path, id);
      } catch (e) {
        flashNotice(errorText(e), true);
      }
    },
    [profile, flashNotice],
  );

  // ---------- Folder / Rename / Move / Copy / Delete ----------

  const transferRemote = useCallback(
    async (items: VolumeItemRef[], destDir: string, move: boolean, overwrite: boolean) => {
      if (isReadOnly) {
        flashNotice("This workspace is in read-only mode. Modifying volume files is disabled.", true);
        return;
      }
      const id = crypto.randomUUID();
      const res = await VolumeService.TransferItems(profile, items, destDir, move, overwrite, id);
      if (move && res.succeeded?.length) setClipboard(null);
      await loadDirectory(currentPathRef.current);
      if (res.errors?.length) {
        flashNotice(res.errors[0], true);
      } else {
        const verb = move ? "Moved" : "Copied";
        const parts: string[] = [];
        if (res.succeeded?.length) parts.push(`${verb} ${res.succeeded.length} ${res.succeeded.length === 1 ? "item" : "items"}`);
        if (res.skipped?.length) parts.push(`skipped ${res.skipped.length} existing`);
        if (parts.length) flashNotice(parts.join(", ") + ".");
      }
    },
    [profile, isReadOnly, loadDirectory, flashNotice],
  );

  const pasteHere = useCallback(async () => {
    if (!clipboard || !currentPathRef.current) return;
    try {
      await transferRemote(clipboard.items, currentPathRef.current, clipboard.mode === "cut", false);
    } catch (e) {
      flashNotice(errorText(e), true);
    }
  }, [clipboard, transferRemote, flashNotice]);

  const deleteConfirmed = async (items: VolumeEntry[]) => {
    setModal(null);
    if (isReadOnly) {
      flashNotice("This workspace is in read-only mode. Deleting volume files is disabled.", true);
      return;
    }
    const id = crypto.randomUUID();
    try {
      const refs: VolumeItemRef[] = items.map((x) => ({ path: x.path, isDir: x.isDir }));
      const res = await VolumeService.DeleteItems(profile, refs, id);
      setSelectedPaths(new Set());
      await loadDirectory(currentPathRef.current);
      const count = res.succeeded?.length ?? 0;
      if (res.errors?.length) flashNotice(res.errors[0], true);
      else flashNotice(`Deleted ${count} ${count === 1 ? "item" : "items"}.`);
    } catch (e) {
      flashNotice(errorText(e), true);
    }
  };

  const queryInSQL = useCallback(
    async (filePath: string) => {
      try {
        const snippet = await VolumeService.SQLSnippet(filePath);
        const name = filePath.split("/").pop() || "volume_query";
        props.onOpenInSQL(snippet, name);
      } catch (e) {
        flashNotice(errorText(e), true);
      }
    },
    [props, flashNotice],
  );

  // ---------- Row selection & interactions ----------

  const onRowClick = (entry: VolumeEntry, e: MouseEvent) => {
    setMenu(null);
    if (e.shiftKey && anchorPath) {
      const a = visibleEntries.findIndex((x) => x.path === anchorPath);
      const b = visibleEntries.findIndex((x) => x.path === entry.path);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const next = new Set(e.metaKey || e.ctrlKey ? selectedPaths : []);
        for (let i = lo; i <= hi; i++) next.add(visibleEntries[i].path);
        setSelectedPaths(next);
        return;
      }
    }
    if (e.metaKey || e.ctrlKey) {
      const next = new Set(selectedPaths);
      if (next.has(entry.path)) next.delete(entry.path);
      else next.add(entry.path);
      setSelectedPaths(next);
      setAnchorPath(entry.path);
      return;
    }
    setSelectedPaths(new Set([entry.path]));
    setAnchorPath(entry.path);
  };

  const onRowDoubleClick = (entry: VolumeEntry, e: MouseEvent) => {
    if (entry.isDir) {
      navigate(entry.path);
      return;
    }
    if (e.altKey || e.shiftKey) {
      openLocally(entry);
      return;
    }
    setSelectedPaths(new Set([entry.path]));
    setPreviewOpen(true);
  };

  const openContextMenu = (e: MouseEvent, target: VolumeEntry | null) => {
    e.preventDefault();
    e.stopPropagation();
    if (target && !selectedPaths.has(target.path)) {
      setSelectedPaths(new Set([target.path]));
      setAnchorPath(target.path);
    }
    const maxW = 220;
    const maxH = 340;
    const x = Math.min(e.clientX, window.innerWidth - maxW);
    const y = Math.min(e.clientY, window.innerHeight - maxH);
    setMenu({ x: Math.max(8, x), y: Math.max(8, y), target });
  };

  // Close context menu on any outside click or resize.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  // ---------- Keyboard shortcuts (Finder / File Explorer ergonomics) ----------

  useEffect(() => {
    if (!props.visible || modal) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inField =
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);

      const mod = isMac ? e.metaKey : e.ctrlKey;

      if (mod && e.key.toLowerCase() === "l") {
        e.preventDefault();
        setPathDraft(currentPathRef.current);
        setEditingPath(true);
        setTimeout(() => pathInputRef.current?.select(), 0);
        return;
      }
      if (inField) return;

      if (e.key === "Escape") {
        if (menu) setMenu(null);
        else if (selectedPaths.size > 0) setSelectedPaths(new Set());
        return;
      }

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (visibleEntries.length === 0) return;
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const curIdx = visibleEntries.findIndex((x) => x.path === anchorPath);
        const nextIdx =
          curIdx === -1 ? (delta > 0 ? 0 : visibleEntries.length - 1) : Math.max(0, Math.min(visibleEntries.length - 1, curIdx + delta));
        const next = visibleEntries[nextIdx];
        setSelectedPaths(new Set([next.path]));
        setAnchorPath(next.path);
        return;
      }

      if (e.key === "Enter" && selectedEntries.length === 1) {
        e.preventDefault();
        const one = selectedEntries[0];
        if (one.isDir) navigate(one.path);
        else setPreviewOpen(true);
        return;
      }

      if (e.key === " ") {
        e.preventDefault();
        setPreviewOpen((v) => !v);
        return;
      }

      if ((e.key === "Backspace" && !mod) || (mod && e.key === "ArrowUp") || (e.altKey && e.key === "ArrowUp")) {
        e.preventDefault();
        goUp();
        return;
      }

      if ((e.altKey && e.key === "ArrowLeft") || (isMac && e.metaKey && e.key === "[")) {
        e.preventDefault();
        goBack();
        return;
      }

      if ((e.altKey && e.key === "ArrowRight") || (isMac && e.metaKey && e.key === "]")) {
        e.preventDefault();
        goForward();
        return;
      }

      if (mod && e.key.toLowerCase() === "a" && currentPathRef.current) {
        e.preventDefault();
        setSelectedPaths(new Set(visibleEntries.map((x) => x.path)));
        return;
      }

      if (mod && e.key.toLowerCase() === "c" && selectedEntries.length > 0 && !window.getSelection()?.toString()) {
        e.preventDefault();
        setClipboard({ mode: "copy", items: selectedEntries.map((x) => ({ path: x.path, isDir: x.isDir })) });
        flashNotice(`Copied ${selectedEntries.length} ${selectedEntries.length === 1 ? "item" : "items"}. Paste in any folder with ${isMac ? "⌘V" : "Ctrl+V"}.`);
        return;
      }

      if (mod && e.key.toLowerCase() === "x" && selectedEntries.length > 0) {
        e.preventDefault();
        setClipboard({ mode: "cut", items: selectedEntries.map((x) => ({ path: x.path, isDir: x.isDir })) });
        return;
      }

      if (mod && e.key.toLowerCase() === "v" && clipboard && currentPathRef.current) {
        e.preventDefault();
        pasteHere();
        return;
      }

      if (e.key === "F2" && selectedEntries.length === 1) {
        e.preventDefault();
        setModal({ kind: "rename", entry: selectedEntries[0] });
        return;
      }

      if ((e.key === "Delete" || (isMac && e.metaKey && e.key === "Backspace")) && selectedEntries.length > 0) {
        e.preventDefault();
        setModal({ kind: "delete", items: selectedEntries });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.visible, modal, menu, visibleEntries, anchorPath, selectedEntries, selectedPaths, clipboard, navigate, goUp, goBack, goForward, pasteHere, flashNotice]);

  // ---------- Render helpers ----------

  const crumbs = useMemo(() => volumeCrumbs(currentPath), [currentPath]);
  const isBookmarked = currentPath !== "" && bookmarks.includes(currentPath);
  const cutSet = useMemo(
    () => new Set(clipboard?.mode === "cut" ? clipboard.items.map((x) => x.path) : []),
    [clipboard],
  );
  const moveSuggestions = useMemo(() => {
    const set = new Set<string>();
    if (currentParsed?.volumeRoot) set.add(currentParsed.volumeRoot);
    if (defaultVolume) set.add(defaultVolume);
    for (const b of bookmarks) set.add(b);
    return [...set].filter((p) => p !== currentPath);
  }, [currentParsed?.volumeRoot, defaultVolume, bookmarks, currentPath]);

  const handleDropOnFolder = async (destPath: string, e: React.DragEvent) => {
    const dragged = internalDragRef.current;
    if (!dragged || dragged.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    setDropTargetPath(null);
    internalDragRef.current = null;
    try {
      await transferRemote(dragged, destPath, true, false);
    } catch (err) {
      flashNotice(errorText(err), true);
    }
  };

  const selectedBytes = selectedEntries.reduce((sum, x) => sum + (x.isDir ? 0 : x.size), 0);
  const activeDrop = modal ? null : nativeDropHover;

  return (
    <div
      ref={layoutRef}
      className={previewOpen ? "vol-layout with-preview" : "vol-layout"}
      {...volumeDropAttrs(profile, currentPath, "current")}
    >
      <VolumeSidebar
        profile={profile}
        currentPath={currentPath}
        defaultVolume={defaultVolume}
        bookmarks={bookmarks}
        visibleCatalogs={visibleCatalogs}
        visibility={ws.meta.visibility}
        onNavigate={navigate}
        onToggleBookmark={toggleBookmark}
      />

      <div className="vol-main">
        {/* Top navigation & path bar */}
        <div className="vol-nav-bar">
          <div className="vol-nav-btns">
            <button
              type="button"
              className="icon-btn"
              title={`Back (${isMac ? "⌘[" : "Alt+←"})`}
              aria-label="Back"
              disabled={histIdx <= 0}
              onClick={goBack}
            >
              <VolIcon kind="back" />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={`Forward (${isMac ? "⌘]" : "Alt+→"})`}
              aria-label="Forward"
              disabled={histIdx < 0 || histIdx >= history.length - 1}
              onClick={goForward}
            >
              <VolIcon kind="forward" />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={`Up one folder (${isMac ? "⌘↑" : "Alt+↑"})`}
              aria-label="Up one folder"
              disabled={!currentParsed?.parent}
              onClick={goUp}
            >
              <VolIcon kind="up" />
            </button>
            <button
              type="button"
              className="icon-btn"
              title="Refresh"
              aria-label="Refresh"
              disabled={!currentPath || loadingDir}
              onClick={() => loadDirectory(currentPath)}
            >
              <VolIcon kind="reload" />
            </button>
          </div>

          <div
            className="vol-path-box"
            onClick={() => {
              if (!editingPath) {
                setPathDraft(currentPath);
                setEditingPath(true);
                setTimeout(() => pathInputRef.current?.select(), 0);
              }
            }}
          >
            {editingPath ? (
              <form
                className="vol-path-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  navigate(pathDraft);
                }}
              >
                <input
                  ref={pathInputRef}
                  className="vol-path-input mono"
                  value={pathDraft}
                  placeholder="/Volumes/catalog/schema/volume"
                  aria-label="Volume path"
                  onChange={(e) => setPathDraft(e.target.value)}
                  onBlur={() => setEditingPath(false)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setEditingPath(false);
                  }}
                />
              </form>
            ) : currentParsed ? (
              <nav className="vol-crumbs" aria-label="Current volume path">
                <span className="vol-crumb-ns mono" title={`${currentParsed.catalog}.${currentParsed.schema}`}>
                  {currentParsed.catalog}.{currentParsed.schema}
                </span>
                <span className="vol-crumb-sep">/</span>
                {crumbs.map((c, idx) => {
                  const isLast = idx === crumbs.length - 1;
                  const isDrop = dropTargetPath === c.path;
                  return (
                    <span key={c.path} className="vol-crumb-group">
                      {idx > 0 && <span className="vol-crumb-sep">/</span>}
                      <button
                        type="button"
                        className={[
                          "vol-crumb",
                          isLast ? "current" : "",
                          isDrop ? "drop-over" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        {...volumeDropAttrs(profile, c.path, "crumb")}
                        onClick={(e) => {
                          e.stopPropagation();
                          navigate(c.path);
                        }}
                        onDragOver={(e) => {
                          if (!internalDragRef.current) return;
                          e.preventDefault();
                          setDropTargetPath(c.path);
                        }}
                        onDragLeave={() => setDropTargetPath((p) => (p === c.path ? null : p))}
                        onDrop={(e) => handleDropOnFolder(c.path, e)}
                      >
                        {c.isVolumeRoot && <VolIcon kind="volume" size={13} className="kind-volume" />}
                        <span>{c.label}</span>
                      </button>
                    </span>
                  );
                })}
              </nav>
            ) : (
              <span className="vol-path-placeholder muted">
                Click or press {isMac ? "⌘L" : "Ctrl+L"} to enter a /Volumes/… path
              </span>
            )}
          </div>

          <div className="vol-nav-right">
            <button
              type="button"
              className="icon-btn"
              title={copiedPath ? "Copied!" : "Copy /Volumes path"}
              aria-label="Copy path"
              disabled={!currentPath}
              onClick={() => copyPath(currentPath)}
            >
              <VolIcon kind={copiedPath ? "check" : "copy"} className={copiedPath ? "ok" : undefined} />
            </button>
            <button
              type="button"
              className={isBookmarked ? "icon-btn on" : "icon-btn"}
              title={isBookmarked ? "Unpin folder" : "Pin folder to Quick access"}
              aria-label={isBookmarked ? "Unpin folder" : "Pin folder"}
              disabled={!currentPath}
              onClick={() => toggleBookmark(currentPath)}
            >
              <VolIcon kind="star" className={isBookmarked ? "kind-star" : undefined} />
            </button>
            <button
              type="button"
              className={previewOpen ? "icon-btn on" : "icon-btn"}
              title="Toggle Quick Look & Inspector (Space)"
              aria-label="Toggle preview pane"
              aria-pressed={previewOpen}
              onClick={() => setPreviewOpen((v) => !v)}
            >
              <VolIcon kind="eye" />
            </button>
          </div>
        </div>

        {/* Action toolbar */}
        <div className="vol-toolbar">
          <div className="vol-toolbar-left">
            <button type="button" className="btn small primary" disabled={!currentPath} onClick={pickUploadFiles}>
              <VolIcon kind="upload" size={13} /> Upload files
            </button>
            <button type="button" className="btn small" disabled={!currentPath} onClick={pickUploadFolder}>
              <VolIcon kind="folder" size={13} /> Upload folder
            </button>
            <button
              type="button"
              className="btn small"
              disabled={!currentPath}
              onClick={() => setModal({ kind: "new-folder" })}
            >
              <VolIcon kind="newFolder" size={13} /> New folder
            </button>

            {selectedEntries.length > 0 && (
              <>
                <span className="vol-sep-v" aria-hidden="true" />
                <button type="button" className="btn small" onClick={() => downloadEntries(selectedEntries)}>
                  <VolIcon kind="download" size={13} /> Download
                </button>
                {selectedEntries.length === 1 && !selectedEntries[0].isDir && (
                  <button type="button" className="btn small" onClick={() => openLocally(selectedEntries[0])}>
                    <VolIcon kind="openLocal" size={13} /> Open
                  </button>
                )}
                {selectedEntries.length === 1 && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => setModal({ kind: "rename", entry: selectedEntries[0] })}
                  >
                    <VolIcon kind="rename" size={13} /> Rename
                  </button>
                )}
                <button
                  type="button"
                  className="btn small"
                  onClick={() => setModal({ kind: "move-copy", mode: "move", items: selectedEntries })}
                >
                  <VolIcon kind="move" size={13} /> Move
                </button>
                <button
                  type="button"
                  className="btn small danger-text"
                  onClick={() => setModal({ kind: "delete", items: selectedEntries })}
                >
                  <VolIcon kind="trash" size={13} /> Delete
                </button>
              </>
            )}
          </div>

          <div className="vol-toolbar-right">
            <input
              className="input small vol-filter"
              type="search"
              placeholder="Filter folder"
              aria-label="Filter items in current folder"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setFilter("")}
              disabled={!currentPath}
            />
          </div>
        </div>

        {/* Clipboard banner */}
        {clipboard && (
          <div className="vol-clipboard-bar">
            <span>
              {clipboard.items.length} {clipboard.items.length === 1 ? "item" : "items"}{" "}
              {clipboard.mode === "cut" ? "ready to move" : "copied"}
            </span>
            <div className="vol-clipboard-acts">
              <button type="button" className="btn small primary" disabled={!currentPath} onClick={pasteHere}>
                <VolIcon kind="paste" size={12} /> Paste here ({isMac ? "⌘V" : "Ctrl+V"})
              </button>
              <button type="button" className="btn small" onClick={() => setClipboard(null)}>
                Clear
              </button>
            </div>
          </div>
        )}

        {/* Inline notice */}
        {notice && (
          <div className={notice.error ? "vol-banner error" : "vol-banner"} role={notice.error ? "alert" : "status"}>
            <span>{notice.text}</span>
            <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => setNotice(null)}>
              <VolIcon kind="x" size={12} />
            </button>
          </div>
        )}

        {/* File list body */}
        <div
          className={[
            "vol-list-stage",
            activeDrop && activeDrop.kind === "current" && (activeDrop.dest || isReadOnly) ? "drop-active" : "",
            activeDrop && isReadOnly ? "drop-readonly" : "",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          <div
            ref={listWrapRef}
            className="vol-list-wrap"
            onClick={() => setSelectedPaths(new Set())}
            onContextMenu={(e) => currentPath && openContextMenu(e, null)}
          >

          {!ready ? (
            <div className="vol-empty">
              <span className="spinner" aria-hidden="true" />
              <span className="muted">Loading volumes…</span>
            </div>
          ) : !currentPath ? (
            <div className="vol-empty">
              <VolIcon kind="volume" size={34} className="kind-volume" />
              <h2>Choose a Unity Catalog volume</h2>
              <p className="muted">
                Browse catalogs and schemas on the left, or press <kbd>{isMac ? "⌘L" : "Ctrl+L"}</kbd> to jump straight
                to a <span className="mono">/Volumes/…</span> path.
              </p>
              <p className="muted">
                You can drag and drop local files and folders straight into any volume folder, preview CSV/JSON/images,
                and query files in SQL.
              </p>
            </div>
          ) : loadingDir && entries.length === 0 ? (
            <div className="vol-empty">
              <span className="spinner" aria-hidden="true" />
              <span className="muted">Loading {currentParsed?.name}…</span>
            </div>
          ) : dirError ? (
            <div className="vol-empty">
              <p className="inline-error" role="alert">
                {dirError}
              </p>
              <button type="button" className="btn small" onClick={() => loadDirectory(currentPath)}>
                Retry
              </button>
            </div>
          ) : entries.length === 0 ? (
            <div className="vol-empty">
              <VolIcon kind="folder" size={32} className="muted" />
              <strong>This folder is empty</strong>
              <p className="muted">Drop local files or folders anywhere here to upload them.</p>
              <div className="vol-empty-btns">
                <button type="button" className="btn small primary" onClick={pickUploadFiles}>
                  <VolIcon kind="upload" size={13} /> Upload files
                </button>
                <button type="button" className="btn small" onClick={() => setModal({ kind: "new-folder" })}>
                  <VolIcon kind="newFolder" size={13} /> New folder
                </button>
              </div>
            </div>
          ) : visibleEntries.length === 0 ? (
            <div className="vol-empty">
              <p className="muted">No items in this folder match “{filter}”.</p>
              <button type="button" className="btn small" onClick={() => setFilter("")}>
                Clear filter
              </button>
            </div>
          ) : (
            <table className="vol-table" role="grid" aria-label="Volume files">
              <thead>
                <tr>
                  <th className="col-name">
                    <button type="button" className="vol-th-btn" onClick={() => toggleSort("name")}>
                      Name {sortBy === "name" ? (sortDir === "asc" ? "▲" : "▼") : ""}
                    </button>
                  </th>
                  <th className="col-kind">
                    <button type="button" className="vol-th-btn" onClick={() => toggleSort("kind")}>
                      Kind {sortBy === "kind" ? (sortDir === "asc" ? "▲" : "▼") : ""}
                    </button>
                  </th>
                  <th className="col-size">
                    <button type="button" className="vol-th-btn right" onClick={() => toggleSort("size")}>
                      Size {sortBy === "size" ? (sortDir === "asc" ? "▲" : "▼") : ""}
                    </button>
                  </th>
                  <th className="col-mod">
                    <button type="button" className="vol-th-btn right" onClick={() => toggleSort("modified")}>
                      Modified {sortBy === "modified" ? (sortDir === "asc" ? "▲" : "▼") : ""}
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visibleEntries.map((entry) => {
                  const selected = selectedPaths.has(entry.path);
                  const isCut = cutSet.has(entry.path);
                  const isDrop = entry.isDir && dropTargetPath === entry.path;
                  const info = fileKindInfo(entry.isDir, entry.ext);
                  return (
                    <tr
                      key={entry.path}
                      className={[
                        "vol-row",
                        selected ? "selected" : "",
                        isCut ? "cut" : "",
                        isDrop ? "drop-over" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      aria-selected={selected}
                      draggable
                      {...(entry.isDir ? volumeDropAttrs(profile, entry.path, "folder") : {})}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRowClick(entry, e);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        onRowDoubleClick(entry, e);
                      }}
                      onContextMenu={(e) => openContextMenu(e, entry)}
                      onDragStart={(e) => {
                        const dragItems = selected
                          ? selectedEntries.map((x) => ({ path: x.path, isDir: x.isDir }))
                          : [{ path: entry.path, isDir: entry.isDir }];
                        internalDragRef.current = dragItems;
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", entry.path);
                      }}
                      onDragEnd={() => {
                        internalDragRef.current = null;
                        setDropTargetPath(null);
                      }}
                      onDragOver={(e) => {
                        if (!entry.isDir || !internalDragRef.current) return;
                        if (internalDragRef.current.some((x) => x.path === entry.path)) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setDropTargetPath(entry.path);
                      }}
                      onDragLeave={() => {
                        if (dropTargetPath === entry.path) setDropTargetPath(null);
                      }}
                      onDrop={(e) => {
                        if (entry.isDir && internalDragRef.current) {
                          handleDropOnFolder(entry.path, e);
                        }
                      }}
                    >
                      <td className="col-name">
                        <div className="vol-name-cell">
                          <VolIcon
                            kind={info.icon}
                            size={15}
                            className={entry.isDir ? "kind-vol-dir" : `kind-vol-${info.icon}`}
                          />
                          <span className="vol-entry-name" title={entry.name}>
                            {entry.name}
                          </span>
                        </div>
                      </td>
                      <td className="col-kind muted">{info.label}</td>
                      <td className="col-size mono muted">{entry.isDir ? "—" : formatBytes(entry.size)}</td>
                      <td
                        className="col-mod muted"
                        title={entry.modified ? new Date(entry.modified).toLocaleString() : undefined}
                      >
                        {entry.modified ? relativeTime(entry.modified) : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          </div>

          {activeDrop && (
            <div className={isReadOnly ? "vol-drop-pill readonly" : "vol-drop-pill"} aria-hidden="true">
              <VolIcon kind="upload" size={16} />
              <div className="vol-drop-pill-text">
                <strong>
                  {isReadOnly
                    ? "Read-only workspace — uploads are disabled"
                    : activeDrop.dest
                      ? activeDrop.kind === "current"
                        ? "Drop files or folders to upload"
                        : "Drop to upload into folder"
                      : "Open a volume first, or drop onto a volume in the sidebar"}
                </strong>
                {!isReadOnly && activeDrop.dest && <span className="mono">{activeDrop.dest}</span>}
              </div>
            </div>
          )}
        </div>

        {/* Transfer progress bar */}
        <TransferBar
          transfers={transfers}
          onDismiss={(id) => setTransfers((prev) => prev.filter((x) => x.id !== id))}
        />

        {/* Bottom status bar */}
        <footer className="vol-status-bar">
          <span>
            {currentPath ? (
              <>
                {visibleEntries.length} {visibleEntries.length === 1 ? "item" : "items"}
                {filter.trim() && entries.length !== visibleEntries.length ? ` of ${entries.length}` : ""}
                {selectedEntries.length > 0 && (
                  <>
                    {" · "}
                    <strong>{selectedEntries.length} selected</strong>
                    {selectedBytes > 0 && ` (${formatBytes(selectedBytes)})`}
                  </>
                )}
              </>
            ) : (
              "No volume selected"
            )}
          </span>
          <span className="vol-status-right">
            {volumeInfo && <span className="vol-pill">{volumeInfo.type || "MANAGED"}</span>}
            {currentPath && (
              <button
                type="button"
                className="link"
                onClick={() => openExternal(databricksVolumeUrl(ws.profile.host, currentPath))}
              >
                Open in Databricks
              </button>
            )}
          </span>
        </footer>
      </div>

      {previewOpen && (
        <PreviewPane
          profile={profile}
          host={ws.profile.host}
          isProd={isProd}
          currentPath={currentPath}
          volumeInfo={volumeInfo}
          selected={selectedEntries}
          onClose={() => setPreviewOpen(false)}
          onDownload={(entry) => downloadEntries([entry])}
          onOpenLocally={openLocally}
          onCopyPath={copyPath}
          onQueryInSQL={queryInSQL}
          onSaved={() => loadDirectory(currentPath)}
          onConfirmProdSave={(name, run) => setModal({ kind: "prod-save", name, run })}
        />
      )}

      {/* Right-click context menu */}
      {menu && (
        <div
          className="vol-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {menu.target && selectedEntries.length === 1 ? (
            <>
              {menu.target.isDir ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    navigate(menu.target!.path);
                    setMenu(null);
                  }}
                >
                  <VolIcon kind="folder" /> Open folder
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setPreviewOpen(true);
                      setMenu(null);
                    }}
                  >
                    <VolIcon kind="eye" /> Quick Look preview
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      openLocally(menu.target!);
                      setMenu(null);
                    }}
                  >
                    <VolIcon kind="openLocal" /> Open locally
                  </button>
                </>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  downloadEntries([menu.target!]);
                  setMenu(null);
                }}
              >
                <VolIcon kind="download" /> {menu.target.isDir ? "Download folder…" : "Download…"}
              </button>
              {props.onImport && !isReadOnly && enabled("A4") && !ws.meta.visibility?.hiddenViews?.includes("sql") &&
                !menu.target.isDir && /\.(csv|json|parquet)$/i.test(menu.target.path) && (
                  <button type="button" role="menuitem" onClick={() => { props.onImport?.(menu.target!.path); setMenu(null); }}>
                    <VolIcon kind="sql" /> Import as table…
                  </button>
                )}
              {!menu.target.isDir && fileKindInfo(false, menu.target.ext).queryable && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    queryInSQL(menu.target!.path);
                    setMenu(null);
                  }}
                >
                  <VolIcon kind="sql" /> Query in SQL
                </button>
              )}
              <div className="vol-menu-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  copyPath(menu.target!.path);
                  setMenu(null);
                }}
              >
                <VolIcon kind="link" /> Copy volume path
              </button>
              {menu.target.isDir && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    toggleBookmark(menu.target!.path);
                    setMenu(null);
                  }}
                >
                  <VolIcon kind="star" /> {bookmarks.includes(menu.target.path) ? "Unpin folder" : "Pin to Quick access"}
                </button>
              )}
              <div className="vol-menu-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setClipboard({ mode: "cut", items: [{ path: menu.target!.path, isDir: menu.target!.isDir }] });
                  setMenu(null);
                }}
              >
                <VolIcon kind="cut" /> Cut
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setClipboard({ mode: "copy", items: [{ path: menu.target!.path, isDir: menu.target!.isDir }] });
                  setMenu(null);
                }}
              >
                <VolIcon kind="copy" /> Copy
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setModal({ kind: "move-copy", mode: "move", items: [menu.target!] });
                  setMenu(null);
                }}
              >
                <VolIcon kind="move" /> Move to…
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setModal({ kind: "rename", entry: menu.target! });
                  setMenu(null);
                }}
              >
                <VolIcon kind="rename" /> Rename…
              </button>
              <div className="vol-menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="danger"
                onClick={() => {
                  setModal({ kind: "delete", items: [menu.target!] });
                  setMenu(null);
                }}
              >
                <VolIcon kind="trash" /> Delete
              </button>
            </>
          ) : menu.target && selectedEntries.length > 1 ? (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  downloadEntries(selectedEntries);
                  setMenu(null);
                }}
              >
                <VolIcon kind="download" /> Download {selectedEntries.length} items…
              </button>
              <div className="vol-menu-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setClipboard({
                    mode: "cut",
                    items: selectedEntries.map((x) => ({ path: x.path, isDir: x.isDir })),
                  });
                  setMenu(null);
                }}
              >
                <VolIcon kind="cut" /> Cut {selectedEntries.length} items
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setClipboard({
                    mode: "copy",
                    items: selectedEntries.map((x) => ({ path: x.path, isDir: x.isDir })),
                  });
                  setMenu(null);
                }}
              >
                <VolIcon kind="copy" /> Copy {selectedEntries.length} items
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setModal({ kind: "move-copy", mode: "move", items: selectedEntries });
                  setMenu(null);
                }}
              >
                <VolIcon kind="move" /> Move to…
              </button>
              <div className="vol-menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="danger"
                onClick={() => {
                  setModal({ kind: "delete", items: selectedEntries });
                  setMenu(null);
                }}
              >
                <VolIcon kind="trash" /> Delete {selectedEntries.length} items
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setModal({ kind: "new-folder" });
                  setMenu(null);
                }}
              >
                <VolIcon kind="newFolder" /> New folder…
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  pickUploadFiles();
                }}
              >
                <VolIcon kind="upload" /> Upload files…
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  pickUploadFolder();
                }}
              >
                <VolIcon kind="folder" /> Upload folder…
              </button>
              {clipboard && (
                <>
                  <div className="vol-menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenu(null);
                      pasteHere();
                    }}
                  >
                    <VolIcon kind="paste" /> Paste {clipboard.items.length}{" "}
                    {clipboard.items.length === 1 ? "item" : "items"} here
                  </button>
                </>
              )}
              <div className="vol-menu-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  copyPath(currentPath);
                  setMenu(null);
                }}
              >
                <VolIcon kind="link" /> Copy folder path
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  loadDirectory(currentPath);
                  setMenu(null);
                }}
              >
                <VolIcon kind="reload" /> Refresh
              </button>
            </>
          )}
        </div>
      )}

      {/* Dialogs */}
      {modal?.kind === "new-folder" && (
        <NewFolderDialog
          parentPath={currentPath}
          onClose={() => setModal(null)}
          onCreate={async (name) => {
            if (isReadOnly) throw new Error("This workspace is in read-only mode.");
            await VolumeService.CreateFolder(profile, currentPath, name);
            await loadDirectory(currentPath);
          }}
        />
      )}

      {modal?.kind === "rename" && (
        <RenameDialog
          entry={modal.entry}
          onClose={() => setModal(null)}
          onRename={async (newName) => {
            if (isReadOnly) throw new Error("This workspace is in read-only mode.");
            const id = crypto.randomUUID();
            const newPath = await VolumeService.RenameItem(profile, modal.entry.path, newName, modal.entry.isDir, id);
            await loadDirectory(currentPath);
            setSelectedPaths(new Set([newPath]));
          }}
        />
      )}

      {modal?.kind === "move-copy" && (
        <MoveCopyDialog
          mode={modal.mode}
          items={modal.items}
          currentPath={currentPath}
          suggestions={moveSuggestions}
          onClose={() => setModal(null)}
          onSubmit={async (destDir, overwrite) => {
            const refs = modal.items.map((x) => ({ path: x.path, isDir: x.isDir }));
            await transferRemote(refs, destDir, modal.mode === "move", overwrite);
          }}
        />
      )}

      {modal?.kind === "upload-conflict" && (
        <UploadConflictDialog
          destDir={modal.destDir}
          plan={modal.plan}
          isProd={isProd}
          onClose={() => setModal(null)}
          onChoose={(overwrite) => {
            const { destDir, localPaths } = modal;
            setModal(null);
            runUpload(destDir, localPaths, overwrite);
          }}
        />
      )}

      {modal?.kind === "prod-upload" && (
        <ConfirmDialog
          title="Upload to production volume?"
          confirmLabel="Upload"
          onClose={() => setModal(null)}
          onConfirm={() => {
            const { destDir, localPaths } = modal;
            setModal(null);
            runUpload(destDir, localPaths, true);
          }}
        >
          <p>
            Upload {modal.plan.fileCount} {modal.plan.fileCount === 1 ? "file" : "files"} ({formatBytes(modal.plan.totalBytes)})
            into <span className="mono">{modal.destDir}</span>?
          </p>
          <p className="muted">This workspace is marked as Production.</p>
        </ConfirmDialog>
      )}

      {modal?.kind === "prod-save" && (
        <ConfirmDialog
          title={`Save changes to ${modal.name}?`}
          confirmLabel="Save file"
          danger
          onClose={() => setModal(null)}
          onConfirm={() => {
            const fn = modal.run;
            setModal(null);
            fn();
          }}
        >
          <p>
            This will overwrite <span className="mono">{modal.name}</span> directly in a production workspace volume.
          </p>
        </ConfirmDialog>
      )}

      {modal?.kind === "delete" && (
        <ConfirmDialog
          title={
            modal.items.length === 1
              ? `Delete ${modal.items[0].name}?`
              : `Delete ${modal.items.length} items?`
          }
          confirmLabel="Delete permanently"
          danger
          requireText={
            isProd ? (modal.items.length === 1 ? modal.items[0].name : "DELETE") : undefined
          }
          onClose={() => setModal(null)}
          onConfirm={() => deleteConfirmed(modal.items)}
        >
          <p>
            {modal.items.length === 1 ? (
              <>
                This permanently deletes <span className="mono">{modal.items[0].name}</span>
                {modal.items[0].isDir ? " and everything inside it" : ""} from the volume. There is no trash for
                Unity Catalog volumes.
              </>
            ) : (
              <>
                This permanently deletes {modal.items.length} selected items (including all files inside any selected
                folders). There is no trash for Unity Catalog volumes.
              </>
            )}
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
