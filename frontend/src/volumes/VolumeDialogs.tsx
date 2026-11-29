import { useEffect, useRef, useState, type FormEvent } from "react";
import type { LocalUploadPlan, VolumeEntry } from "../../bindings/dbx-desktop";
import { Modal } from "../dialogs";
import { errorText } from "../lib";
import { bookmarkDisplay, formatBytes, normalizeVolumeInput, renameSelectEnd } from "./paths";

export function NewFolderDialog(props: {
  parentPath: string;
  onCreate: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    setError("");
    try {
      await props.onCreate(trimmed);
      props.onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title="New folder" onClose={props.onClose} locked={busy}>
      <form onSubmit={submit}>
        <div className="dialog-body">
          <div className="field">
            <label htmlFor="vol-new-folder">Folder name</label>
            <input
              id="vol-new-folder"
              className="input"
              autoFocus
              required
              placeholder="e.g. 2026-q4"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <span className="hint mono">Inside {props.parentPath}</span>
          </div>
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
          <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
            {busy ? "Creating…" : "Create folder"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function RenameDialog(props: {
  entry: VolumeEntry;
  onRename: (newName: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(props.entry.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(0, renameSelectEnd(props.entry.name, props.entry.isDir));
  }, [props.entry.name, props.entry.isDir]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || trimmed === props.entry.name) {
      props.onClose();
      return;
    }
    setBusy(true);
    setError("");
    try {
      await props.onRename(trimmed);
      props.onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={`Rename ${props.entry.isDir ? "folder" : "file"}`} onClose={props.onClose} locked={busy}>
      <form onSubmit={submit}>
        <div className="dialog-body">
          <div className="field">
            <label htmlFor="vol-rename-input">New name</label>
            <input
              ref={inputRef}
              id="vol-rename-input"
              className="input"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            {props.entry.isDir && (
              <span className="hint">Renaming a folder copies its contents to the new path and removes the old folder.</span>
            )}
          </div>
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
          <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
            {busy ? "Renaming…" : "Rename"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function MoveCopyDialog(props: {
  mode: "move" | "copy";
  items: VolumeEntry[];
  currentPath: string;
  suggestions: string[];
  onSubmit: (destDir: string, overwrite: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const [dest, setDest] = useState(props.currentPath);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const clean = normalizeVolumeInput(dest);
  const verb = props.mode === "move" ? "Move" : "Copy";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!clean) {
      setError("Enter a valid /Volumes/<catalog>/<schema>/<volume> path.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await props.onSubmit(clean, overwrite);
      props.onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={`${verb} ${props.items.length === 1 ? props.items[0].name : `${props.items.length} items`}`} onClose={props.onClose} locked={busy}>
      <form onSubmit={submit}>
        <div className="dialog-body">
          <div className="field">
            <label htmlFor="vol-dest-path">Destination folder</label>
            <input
              id="vol-dest-path"
              className="input mono"
              autoFocus
              required
              placeholder="/Volumes/catalog/schema/volume/folder"
              value={dest}
              onChange={(e) => setDest(e.target.value)}
            />
          </div>
          {props.suggestions.length > 0 && (
            <div className="field">
              <span className="label">Quick destinations</span>
              <div className="vol-dest-chips">
                {props.suggestions.map((s) => {
                  const d = bookmarkDisplay(s);
                  return (
                    <button
                      key={s}
                      type="button"
                      className={dest === s ? "btn small primary" : "btn small"}
                      title={s}
                      onClick={() => setDest(s)}
                    >
                      {d.title}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <label className="check">
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
            <span>Replace existing files with the same name</span>
          </label>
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
          <button type="submit" className="btn primary" disabled={busy || !clean}>
            {busy ? `${verb === "Move" ? "Moving" : "Copying"}…` : `${verb} here`}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function UploadConflictDialog(props: {
  destDir: string;
  plan: LocalUploadPlan;
  isProd: boolean;
  onChoose: (overwrite: boolean) => void;
  onClose: () => void;
}) {
  const conflicts = props.plan.conflicts ?? [];
  return (
    <Modal title="Replace existing items?" onClose={props.onClose}>
      <div className="dialog-body">
        <p>
          Uploading {props.plan.fileCount} {props.plan.fileCount === 1 ? "file" : "files"} ({formatBytes(props.plan.totalBytes)}) to{" "}
          <span className="mono">{props.destDir}</span>.
        </p>
        <p>
          {conflicts.length === 1
            ? `“${conflicts[0]}” already exists in this folder.`
            : `${conflicts.length} items already exist in this folder:`}
        </p>
        {conflicts.length > 1 && (
          <ul className="vol-conflict-list mono">
            {conflicts.slice(0, 8).map((c) => (
              <li key={c}>{c}</li>
            ))}
            {conflicts.length > 8 && <li className="muted">…and {conflicts.length - 8} more</li>}
          </ul>
        )}
        {props.isProd && (
          <p className="muted">
            <strong>Production workspace:</strong> replacing files overwrites live data immediately.
          </p>
        )}
      </div>
      <div className="dialog-foot">
        <button type="button" className="btn" onClick={props.onClose}>
          Cancel
        </button>
        <button type="button" className="btn" onClick={() => props.onChoose(false)}>
          Skip existing
        </button>
        <button type="button" className={props.isProd ? "btn danger" : "btn primary"} onClick={() => props.onChoose(true)}>
          Replace existing
        </button>
      </div>
    </Modal>
  );
}
