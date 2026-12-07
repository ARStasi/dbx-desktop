import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { NotebookService, SQLService, type WorkspaceItem, type WorkspacePlaces } from "../../bindings/dbx-desktop";
import { Modal } from "../dialogs";
import { errorText, relativeTime } from "../lib";
import { crumbs, notebookName, pyFileName, sqlName } from "./wspath";

/**
 * What the workspace browser lists and saves: .sql files for the SQL
 * scratchpad, or Python notebooks / .py files for the notebook view.
 */
export interface WorkspaceKind {
  /** "file" or "notebook", for messages. */
  noun: string;
  places(profile: string): Promise<WorkspacePlaces>;
  list(profile: string, folder: string): Promise<WorkspaceItem[] | null>;
  /** What is at a path: "" for nothing, "file" for an item of this kind. */
  itemKind(profile: string, path: string): Promise<string>;
  createFolder?(profile: string, folder: string, name: string): Promise<string>;
  /** The name a typed name is saved as, or "" when it is unusable. */
  targetName(name: string): string;
  /** How the saved item is described under the name field. */
  savedAs(target: string): ReactNode;
  emptyFolder: string;
  /** Where the name field's selection ends, to preselect the name without an extension. */
  nameEnd(value: string): number;
}

export const SQL_FILES: WorkspaceKind = {
  noun: "file",
  places: (p) => SQLService.WorkspacePlaces(p),
  list: (p, f) => SQLService.ListWorkspace(p, f),
  itemKind: (p, path) => SQLService.WorkspaceItemKind(p, path),
  createFolder: (p, f, n) => SQLService.CreateWorkspaceFolder(p, f, n),
  targetName: sqlName,
  savedAs: (t) => (
    <>
      Saved as a workspace file, <span className="mono">{t || "name.sql"}</span>.
    </>
  ),
  emptyFolder: "No folders or .sql files here.",
  nameEnd: (v) => {
    const dot = v.toLowerCase().lastIndexOf(".sql");
    return dot > 0 ? dot : v.length;
  },
};

export const NOTEBOOKS: WorkspaceKind = {
  noun: "notebook",
  places: (p) => NotebookService.NotebookPlaces(p),
  list: (p, f) => NotebookService.ListNotebookFolder(p, f),
  itemKind: (p, path) => NotebookService.NotebookItemKind(p, path),
  createFolder: (p, f, n) => NotebookService.CreateNotebookWorkspaceFolder(p, f, n),
  targetName: notebookName,
  savedAs: (t) => (
    <>
      Saved as a Python notebook, <span className="mono">{t || "name"}</span>.
    </>
  ),
  emptyFolder: "No folders, Python notebooks, or .py files here.",
  nameEnd: (v) => {
    const dot = v.toLowerCase().lastIndexOf(".py");
    return dot > 0 ? dot : v.length;
  },
};

export type IconKind =
  | "folder"
  | "repo"
  | "file"
  | "home"
  | "up"
  | "reload"
  | "cloud"
  | "computer"
  | "trash"
  | "rename"
  | "tag"
  | "newfolder";

const paths: Record<IconKind, ReactNode> = {
  folder: <path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z" />,
  newfolder: (
    <>
      <path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z" />
      <path d="M8 7v4M6 9h4" />
    </>
  ),
  repo: (
    <>
      <circle cx="5" cy="4" r="1.5" />
      <circle cx="5" cy="12" r="1.5" />
      <circle cx="11" cy="6" r="1.5" />
      <path d="M5 5.5v5M11 7.5c0 2-3 2-6 3" />
    </>
  ),
  file: (
    <>
      <path d="M4 2h5l3 3v9H4z" />
      <path d="M9 2v3h3" />
    </>
  ),
  home: <path d="M2.5 7.5 8 3l5.5 4.5M4 6.5V13h8V6.5" />,
  up: <path d="M8 13V3.5M4 7l4-4 4 4" />,
  reload: (
    <>
      <path d="M13 8a5 5 0 1 1-1.46-3.54" />
      <path d="M13 2.5V5h-2.5" />
    </>
  ),
  cloud: <path d="M4.5 12.5a3 3 0 0 1-.4-5.97A4 4 0 0 1 11.8 5.6 3.5 3.5 0 0 1 11.5 12.5z" />,
  computer: (
    <>
      <rect x="2.5" y="3" width="11" height="7.5" rx="1" />
      <path d="M1.5 13h13" />
    </>
  ),
  trash: (
    <>
      <path d="M2.5 4.5h11M6 4.5V3h4v1.5" />
      <path d="M3.8 4.5 4.5 13.5h7l.7-9M6.7 7v4M9.3 7v4" />
    </>
  ),
  rename: (
    <>
      <path d="M11.2 2.8a1.5 1.5 0 0 1 2.1 2.1l-7.2 7.2-3 .8.8-3z" />
    </>
  ),
  tag: (
    <>
      <path d="M2.5 8.2V3.5a1 1 0 0 1 1-1h4.7l5.3 5.3a1 1 0 0 1 0 1.4l-4.3 4.3a1 1 0 0 1-1.4 0z" />
      <circle cx="5.5" cy="5.5" r="0.8" fill="currentColor" />
    </>
  ),
};

export function WsIcon(props: { kind: IconKind; className?: string }) {
  return (
    <svg
      className={`icon ${props.className ?? ""}`}
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[props.kind]}
    </svg>
  );
}

type Load = { state: "loading" | "ready" | "error"; items: WorkspaceItem[]; error: string };

/** Breadcrumbs, Home, Up, Reload, and optional New Folder for a workspace folder. */
function FolderNav(props: {
  folder: string;
  home: string;
  onFolder: (path: string) => void;
  onReload: () => void;
  onCreateFolder?: (name: string) => Promise<void>;
}) {
  const parts = crumbs(props.folder);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submitFolder = async () => {
    const trimmed = newName.trim();
    if (!trimmed || !props.onCreateFolder) return;
    setBusy(true);
    setErr("");
    try {
      await props.onCreateFolder(trimmed);
      setNewName("");
      setCreating(false);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ws-nav">
      <div className="cat-row">
        <button
          type="button"
          className="icon-btn"
          title="Home folder"
          aria-label="Home folder"
          disabled={!props.home || props.folder === props.home}
          onClick={() => props.onFolder(props.home)}
        >
          <WsIcon kind="home" />
        </button>
        <button
          type="button"
          className="icon-btn"
          title="Up one folder"
          aria-label="Up one folder"
          disabled={parts.length < 2}
          onClick={() => props.onFolder(parts[parts.length - 2].path)}
        >
          <WsIcon kind="up" />
        </button>
        <span className="toolbar-gap" />
        {props.onCreateFolder && (
          <button
            type="button"
            className="icon-btn"
            title="New folder"
            aria-label="New folder"
            onClick={() => {
              setCreating((c) => !c);
              setErr("");
            }}
          >
            <WsIcon kind="newfolder" />
          </button>
        )}
        <button type="button" className="icon-btn" title="Reload" aria-label="Reload" onClick={props.onReload}>
          <WsIcon kind="reload" />
        </button>
      </div>
      {creating && (
        <div className="ws-new-folder">
          <input
            className="input small"
            autoFocus
            placeholder="New folder name…"
            aria-label="New folder name"
            value={newName}
            disabled={busy}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submitFolder();
              } else if (e.key === "Escape") {
                setCreating(false);
                setNewName("");
                setErr("");
              }
            }}
          />
          <button type="button" className="btn small" disabled={busy || !newName.trim()} onClick={submitFolder}>
            {busy ? "Creating…" : "Create"}
          </button>
        </div>
      )}
      {err && <div className="inline-error">{err}</div>}
      <nav className="ws-crumbs" aria-label="Workspace folder">
        {parts.map((c, i) => (
          <span key={c.path}>
            {i === parts.length - 1 ? (
              <strong aria-current="location">{c.name}</strong>
            ) : (
              <>
                <button type="button" className="ws-crumb" onClick={() => props.onFolder(c.path)}>
                  {c.name}
                </button>
                <span className="ws-sep">/</span>
              </>
            )}
          </span>
        ))}
      </nav>
    </div>
  );
}

/** The folders and files (or notebooks) in one workspace folder. */
function FolderList(props: {
  kind: WorkspaceKind;
  profile: string;
  folder: string;
  reloadKey: number;
  /** The workspace path to mark as current. */
  current?: string;
  onFolder: (path: string) => void;
  onFile: (item: WorkspaceItem) => void;
  fileTitle: string;
  empty: string;
}) {
  const [load, setLoad] = useState<Load>({ state: "loading", items: [], error: "" });
  useEffect(() => {
    let live = true;
    setLoad({ state: "loading", items: [], error: "" });
    props.kind.list(props.profile, props.folder)
      .then((items) => live && setLoad({ state: "ready", items: items ?? [], error: "" }))
      .catch((e) => live && setLoad({ state: "error", items: [], error: errorText(e) }));
    return () => {
      live = false;
    };
  }, [props.kind, props.profile, props.folder, props.reloadKey]);

  if (load.state === "loading") return <div className="tree-note">Loading…</div>;
  if (load.state === "error") return <div className="tree-note error">{load.error}</div>;
  if (load.items.length === 0) return <div className="tree-note">{props.empty}</div>;
  return (
    <ul className="tree" role="tree">
      {load.items.map((it) => (
        <li key={it.path} role="treeitem">
          <div className="tree-row">
            <button
              type="button"
              className="tree-main"
              aria-current={it.path === props.current ? "true" : undefined}
              title={it.kind === "file" ? `${props.fileTitle} ${it.path}` : it.path}
              onClick={() => (it.kind === "file" ? props.onFile(it) : props.onFolder(it.path))}
            >
              <WsIcon kind={it.kind as IconKind} className={`kind-ws-${it.kind}`} />
              <span className="tree-name">{it.name}</span>
              {it.format && (
                <span className={`kind-pill kind-${it.format === "script" ? "script" : "notebook"}`}>
                  {it.format === "script" ? "PY" : "NB"}
                </span>
              )}
              {it.kind === "file" && <span className="tree-hint">{relativeTime(it.modified)}</span>}
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function usePlaces(kind: WorkspaceKind, profile: string, reloadKey: number) {
  const [places, setPlaces] = useState<WorkspacePlaces | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    kind.places(profile)
      .then((p) => {
        if (!live) return;
        setPlaces(p);
        setError("");
      })
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [kind, profile, reloadKey]);
  return { places, error };
}

/** The Workspace side panel: recent workspace files and a folder browser. */
export function WorkspacePanel(props: {
  kind?: WorkspaceKind;
  profile: string;
  /** Changes whenever a file is saved, so the lists refresh. */
  reloadKey: number;
  current?: string;
  onOpen: (remotePath: string) => void;
}) {
  const kind = props.kind ?? SQL_FILES;
  const [retry, setRetry] = useState(0);
  const { places, error } = usePlaces(kind, props.profile, props.reloadKey + retry);
  const [folder, setFolder] = useState("");
  const [listKey, setListKey] = useState(0);

  // Start in the folder last saved to.
  useEffect(() => {
    if (places && !folder) setFolder(places.lastFolder || places.home);
  }, [places, folder]);
  useEffect(() => setFolder(""), [props.profile]);

  if (error && !places) {
    return (
      <div className="side-body">
        <div className="tree-note error">
          {error}{" "}
          <button className="link" onClick={() => setRetry((n) => n + 1)}>
            Retry
          </button>
        </div>
      </div>
    );
  }
  if (!places || !folder) {
    return (
      <div className="side-body">
        <div className="tree-note">Loading…</div>
      </div>
    );
  }
  const recent = (places.recent ?? []).slice(0, 8);
  return (
    <div className="side-body ws">
      {recent.length > 0 && (
        <section aria-label="Recent workspace files">
          <h3 className="ws-heading">Recent</h3>
          <ul className="side-list">
            {recent.map((r) => (
              <li key={r.path}>
                <button
                  onClick={() => props.onOpen(r.path)}
                  title={r.path}
                  aria-current={r.path === props.current ? "true" : undefined}
                >
                  <span className="ws-recent-name">
                    <span className="tree-name">{r.name}</span>
                    {r.unsaved && (
                      <span
                        className="unsaved remote"
                        title="Has edits not saved to the workspace"
                        aria-label="not saved to the workspace"
                      >
                        ●
                      </span>
                    )}
                  </span>
                  <span className="tree-hint">{relativeTime(r.opened)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-label="Browse the workspace">
        <h3 className="ws-heading">Browse</h3>
        <FolderNav
          folder={folder}
          home={places.home}
          onFolder={setFolder}
          onReload={() => setListKey((n) => n + 1)}
        />
        <FolderList
          kind={kind}
          profile={props.profile}
          folder={folder}
          reloadKey={listKey + props.reloadKey}
          current={props.current}
          onFolder={setFolder}
          onFile={(it) => props.onOpen(it.path)}
          fileTitle="Open"
          empty={kind.emptyFolder}
        />
      </section>
    </div>
  );
}

/**
 * Chooses a workspace folder, name, and options, then calls onSave to upload there.
 * onSave throws to show an error and keep the dialog open.
 */
export function SaveToWorkspaceDialog(props: {
  kind?: WorkspaceKind;
  profile: string;
  defaultName: string;
  /** When set, lets the user pick between Databricks Notebook and raw .py file. */
  defaultFormat?: "notebook" | "script";
  /** Extra sentence under the name field, such as what happens to the scratch copy. */
  note?: string;
  onClose: () => void;
  onSave: (folder: string, name: string, opts: { keepLocal: boolean; format: "notebook" | "script" }) => Promise<void>;
}) {
  const kind = props.kind ?? SQL_FILES;
  const allowFormat = props.defaultFormat !== undefined;
  const { places, error: placesError } = usePlaces(kind, props.profile, 0);
  const [folder, setFolder] = useState("");
  const [name, setName] = useState(props.defaultName);
  const [format, setFormat] = useState<"notebook" | "script">(props.defaultFormat ?? "notebook");
  const [keepLocal, setKeepLocal] = useState(false);
  const [listKey, setListKey] = useState(0);
  const [replace, setReplace] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (places && !folder) setFolder(places.lastFolder || places.home);
  }, [places, folder]);

  const target = allowFormat ? (format === "script" ? pyFileName(name) : notebookName(name)) : kind.targetName(name);
  const expectedExistingKind = allowFormat && format === "script" ? "pyfile" : "file";

  // Any change to the target cancels a pending "replace" confirmation.
  const changeFolder = useCallback((f: string) => {
    setFolder(f);
    setReplace("");
    setError("");
  }, []);

  const createFolder = kind.createFolder
    ? async (folderName: string) => {
        const created = await kind.createFolder!(props.profile, folder, folderName);
        setListKey((n) => n + 1);
        changeFolder(created);
      }
    : undefined;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!folder || !target) return;
    const path = `${folder.replace(/\/$/, "")}/${target}`;
    setBusy(true);
    setError("");
    try {
      if (replace !== path) {
        const there = await kind.itemKind(props.profile, path);
        if (there === expectedExistingKind) {
          setReplace(path);
          setBusy(false);
          return;
        }
        if (there) {
          setError(`${target} is a ${there} in this folder. Choose another name.`);
          setBusy(false);
          return;
        }
      }
      await props.onSave(folder, target, { keepLocal, format });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title="Publish to workspace" onClose={props.onClose} locked={busy}>
      <form onSubmit={submit}>
        <div className="dialog-body ws-save">
          <div className="field">
            <span className="label">Folder</span>
            {placesError && !places ? (
              <div className="tree-note error">{placesError}</div>
            ) : !folder || !places ? (
              <div className="tree-note">Loading…</div>
            ) : (
              <div className="ws-picker">
                <FolderNav
                  folder={folder}
                  home={places.home}
                  onFolder={changeFolder}
                  onReload={() => setListKey((n) => n + 1)}
                  onCreateFolder={createFolder}
                />
                <div className="ws-picker-list">
                  <FolderList
                    kind={kind}
                    profile={props.profile}
                    folder={folder}
                    reloadKey={listKey}
                    onFolder={changeFolder}
                    onFile={(it) => {
                      setName(it.name);
                      if (allowFormat && (it.format === "script" || it.format === "notebook")) {
                        setFormat(it.format);
                      }
                      setReplace("");
                    }}
                    fileTitle="Use the name of"
                    empty="This folder is empty."
                  />
                </div>
              </div>
            )}
          </div>
          {allowFormat && (
            <div className="field">
              <span className="label">Workspace asset type</span>
              <div className="choice">
                <label>
                  <input
                    type="radio"
                    name="ws-format"
                    checked={format === "notebook"}
                    onChange={() => {
                      setFormat("notebook");
                      setReplace("");
                      setError("");
                    }}
                  />
                  <span>Databricks Notebook</span>
                </label>
                <label>
                  <input
                    type="radio"
                    name="ws-format"
                    checked={format === "script"}
                    onChange={() => {
                      setFormat("script");
                      setReplace("");
                      setError("");
                    }}
                  />
                  <span>Python file (.py)</span>
                </label>
              </div>
            </div>
          )}
          <div className="field">
            <label htmlFor="ws-name">Name</label>
            <input
              id="ws-name"
              className="input"
              autoFocus
              required
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setReplace("");
                setError("");
              }}
              onFocus={(e) => e.target.setSelectionRange(0, kind.nameEnd(e.target.value))}
            />
            <span className="hint">
              {allowFormat ? (
                format === "script" ? (
                  <>
                    Saved as a Python workspace file, <span className="mono">{target || "name.py"}</span>.
                  </>
                ) : (
                  <>
                    Saved as a Python notebook, <span className="mono">{target || "name"}</span>.
                  </>
                )
              ) : (
                kind.savedAs(target)
              )}{" "}
              {keepLocal
                ? "Your local scratch copy stays untouched."
                : (props.note ?? "The scratch copy is removed once it is saved.")}
            </span>
          </div>
          <label className="check">
            <input type="checkbox" checked={keepLocal} onChange={(e) => setKeepLocal(e.target.checked)} />
            <span>Keep local scratch copy (publish a copy instead of moving)</span>
          </label>
          {replace && (
            <p className="ws-warn" role="alert">
              <strong>{target}</strong> already exists in this folder. Save again to replace it.
            </p>
          )}
          {error && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="dialog-foot">
          <button type="button" className="btn" onClick={props.onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            className={replace ? "btn danger" : "btn primary"}
            disabled={busy || !folder || !target}
          >
            {busy ? "Publishing…" : replace ? "Replace" : "Publish"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Converts a scratchpad into a permanent local file (e.g. inside a Git repo or project folder). */
export function ConvertToLocalDialog(props: {
  name: string;
  isNotebook?: boolean;
  onClose: () => void;
  onConvert: (opts: { keepCopy: boolean; stripNotebookHeader: boolean }) => Promise<void>;
}) {
  const [keepCopy, setKeepCopy] = useState(false);
  const [stripHeader, setStripHeader] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await props.onConvert({ keepCopy, stripNotebookHeader: stripHeader });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title="Convert to project file" onClose={props.onClose} locked={busy}>
      <form onSubmit={submit}>
        <div className="dialog-body">
          <p>
            Save <strong className="mono">{props.name}</strong> into a permanent local folder (such as a Git
            repository or project directory).
          </p>
          <div className="field">
            <span className="label">Scratchpad handling</span>
            <div className="choice">
              <label>
                <input type="radio" name="local-mode" checked={!keepCopy} onChange={() => setKeepCopy(false)} />
                <span>Move (remove scratch copy)</span>
              </label>
              <label>
                <input type="radio" name="local-mode" checked={keepCopy} onChange={() => setKeepCopy(true)} />
                <span>Copy (keep scratchpad)</span>
              </label>
            </div>
          </div>
          {props.isNotebook && (
            <label className="check">
              <input type="checkbox" checked={stripHeader} onChange={(e) => setStripHeader(e.target.checked)} />
              <span>Convert to plain Python script (remove Databricks notebook cell headers)</span>
            </label>
          )}
          {error && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="dialog-foot">
          <button type="button" className="btn" onClick={props.onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? "Choosing location…" : "Choose folder…"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Asks what to do when the workspace file changed or vanished since it was downloaded. */
export function ConflictDialog(props: {
  name: string;
  remotePath: string;
  missing: boolean;
  onClose: () => void;
  onOverwrite: () => void;
  onLoadRemote: () => void;
}) {
  return (
    <Modal title={props.missing ? `${props.name} is no longer in the workspace` : `${props.name} changed in the workspace`} onClose={props.onClose}>
      <div className="dialog-body">
        {props.missing ? (
          <p>
            <span className="mono">{props.remotePath}</span> was deleted or moved since you opened it. Saving creates
            it again at that path.
          </p>
        ) : (
          <p>
            Someone changed <span className="mono">{props.remotePath}</span> in Databricks since you opened it. Replace
            their version with yours, or load theirs and discard your edits.
          </p>
        )}
      </div>
      <div className="dialog-foot">
        <button type="button" className="btn" onClick={props.onClose} autoFocus>
          Cancel
        </button>
        {!props.missing && (
          <button type="button" className="btn" onClick={props.onLoadRemote}>
            Load workspace version
          </button>
        )}
        <button type="button" className={props.missing ? "btn primary" : "btn danger"} onClick={props.onOverwrite}>
          {props.missing ? "Save it again" : "Replace with mine"}
        </button>
      </div>
    </Modal>
  );
}
