import { useState, useRef, useEffect } from "react";
import { ProjectService, type PythonReport, type ProjectEdits, type SearchReview } from "../../bindings/dbx-desktop";
import { errorText } from "../lib";
import { Modal } from "../dialogs";
import { compareCells, type Diff } from "./drift";
import type { ScriptEditorHandle } from "../notebook/ScriptEditor";

export function SearchDialog({
  projectId,
  dirty,
  onOpen,
  onChange,
  onClose,
}: {
  projectId: string;
  dirty: boolean;
  onOpen: (path: string) => void;
  onChange: () => void;
  onClose: () => void;
}) {
  const [find, setFind] = useState("");
  const [replace, setReplace] = useState("");
  const [filter, setFilter] = useState("");
  const [review, setReview] = useState<SearchReview>();
  const [selection, setSelection] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [applied, setApplied] = useState<ProjectEdits>();
  const [confirm, setConfirm] = useState(false);
  const call = useRef<ReturnType<typeof ProjectService.SearchProject>>();
  const clear = () => {
    setReview(undefined);
    setSelection([]);
    setConfirm(false);
    setError("");
  };
  const search = async () => {
    if (!find || busy) return;
    clear();
    setBusy(true);
    try {
      call.current = ProjectService.SearchProject(projectId, find, replace, filter);
      setReview(await call.current);
    } catch (e) {
      setError(errorText(e));
    } finally {
      call.current = undefined;
      setBusy(false);
    }
  };
  const apply = async (undo: boolean) => {
    const key = undo ? applied?.undo : review?.ticket;
    if (!key || busy || dirty) return;
    setBusy(true);
    setError("");
    try {
      const result = await ProjectService.ApplyProjectEdits(key, undo ? [] : selection, true);
      setApplied(result);
      clear();
      if (result.changed?.length) onChange();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Search project files" onClose={onClose} locked={busy}>
      <div className="dialog-body project-tools">
        <p className="muted">
          Literal, case-sensitive matches in saved source. Skips ignored, generated, binary, linked and credential
          files. Select files to replace all matches within them. Keep this window open to undo the most recent
          replacement for up to 20 minutes.
        </p>
        <fieldset disabled={busy}>
          <label className="proj-field">
            Find
            <input
              autoFocus
              value={find}
              onChange={(e) => {
                setFind(e.target.value);
                clear();
              }}
            />
          </label>
          <label className="proj-field">
            Replacement
            <input
              value={replace}
              onChange={(e) => {
                setReplace(e.target.value);
                clear();
              }}
              placeholder="Leave blank to delete matches"
            />
          </label>
          <label className="proj-field">
            Path contains
            <input
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                clear();
              }}
              placeholder="e.g. src/ or .sql"
            />
          </label>
          <button className="btn" disabled={!find} onClick={search}>
            Search and preview
          </button>
        </fieldset>
        {busy && (
          <p role="status">
            Working…{" "}
            {call.current && (
              <button className="link" onClick={() => void call.current?.cancel()}>
                Cancel search
              </button>
            )}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        {dirty && <p className="notice">Save your editor changes before replacing files or opening matches.</p>}
        {applied && (
          <div role="status">
            <p>
              Changed {applied.changed?.length ?? 0} files.{" "}
              {(applied.conflicts?.length ?? 0) > 0 &&
                "Skipped changed or unavailable files · " + applied.conflicts?.join(", ")}
            </p>
            {applied.undo && (
              <button className="btn" disabled={busy} onClick={() => apply(true)}>
                Undo last replacement
              </button>
            )}
          </div>
        )}
        {review && (
          <>
            <p>
              {review.result.matches?.length ?? 0} matching files · {review.result.scanned} scanned{" "}
              {review.result.limited ? " · Partial results, narrow your search" : ""}
            </p>
            {review.result.matches?.map((m) => (
              <div className="proj-task-row" key={m.path}>
                <label>
                  <input
                    type="checkbox"
                    disabled={dirty || busy || replace === find}
                    checked={selection.includes(m.path)}
                    onChange={(e) => {
                      setConfirm(false);
                      setSelection(e.target.checked ? [...selection, m.path] : selection.filter((x) => x !== m.path));
                    }}
                  />{" "}
                  {m.path} · {m.count} matches
                </label>
                <button className="link" disabled={busy || dirty} onClick={() => onOpen(m.path)}>
                  Open file · line {m.line}
                </button>
                <pre>− {m.preview}</pre>
                <pre>+ {m.preview.split(find).join(replace)}</pre>
              </div>
            ))}
            {selection.length > 0 && (
              <label>
                <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} /> Replace every
                occurrence in the {selection.length} selected files. Files changed on disk will be skipped.
              </label>
            )}
          </>
        )}
      </div>
      <div className="dialog-foot">
        <button className="btn" disabled={busy} onClick={onClose}>
          Close
        </button>
        <button className="btn primary" disabled={!confirm || busy || dirty} onClick={() => apply(false)}>
          Apply replacement
        </button>
      </div>
    </Modal>
  );
}

export function PythonDialog({
  source,
  editor,
  onClose,
}: {
  source: string;
  editor: ScriptEditorHandle | null;
  onClose: () => void;
}) {
  const [report, setReport] = useState<PythonReport>();
  const [error, setError] = useState("");
  useEffect(() => {
    const p = editor?.position() ?? { line: 1, column: 0 };
    const query = ProjectService.InspectPython(source, p.line, p.column);
    let current = true;
    query
      .then((r) => {
        if (current) setReport(r);
      })
      .catch((e) => {
        if (current) setError(errorText(e));
      });
    return () => {
      current = false;
      void query.cancel();
    };
  }, [source, editor]);
  const go = (line: number) => {
    onClose();
    requestAnimationFrame(() => editor?.goTo(line));
  };
  return (
    <Modal title="Local Python analysis" onClose={onClose}>
      <div className="dialog-body project-tools">
        {error ? (
          <p role="alert">{error}</p>
        ) : !report ? (
          <p>Checking syntax and definitions…</p>
        ) : (
          <>
            <p>
              {report.interpreter} · Python {report.version} · {report.engine}
            </p>
            <p className="muted">
              Open buffer only, isolated from project execution. Optional Jedi supplies completions from the local
              interpreter. No installation or upload.
            </p>
            {report.diagnostic ? (
              <button className="link" onClick={() => go(report.line)}>
                Line {report.line} · {report.diagnostic}
              </button>
            ) : (
              <p>No syntax errors found.</p>
            )}
            <strong>Definitions</strong>
            {report.symbols?.map((s, i) => (
              <button className="link" key={i} onClick={() => go(s.line)}>
                {s.name} · line {s.line}
              </button>
            ))}
            <strong>Completions at cursor</strong>
            {report.completions?.length ? (
              report.completions.map((s, i) => (
                <button
                  className="link"
                  key={i}
                  onClick={() => {
                    onClose();
                    requestAnimationFrame(() => editor?.completeName(s));
                  }}
                >
                  {s}
                </button>
              ))
            ) : (
              <p>
                {report.engine === "Python AST"
                  ? "Jedi unavailable. Syntax checks and symbol navigation still work."
                  : "No suggestions."}
              </p>
            )}
          </>
        )}
      </div>
      <div className="dialog-foot">
        <button className="btn" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}

export function CellDiff({ projectId, path, staged }: { projectId: string; path: string; staged: boolean }) {
  const [rows, setRows] = useState<Diff[]>();
  useEffect(() => {
    let current = true;
    const call = ProjectService.NotebookDiff(projectId, path, staged);
    call
      .then((v) => {
        if (current) setRows(compareCells(v.before, v.after));
      })
      .catch(() => {
        if (current) setRows([]);
      });
    return () => {
      current = false;
      void call.cancel();
    };
  }, [projectId, path, staged]);
  if (!rows?.length) return null;
  return (
    <div>
      <strong>Notebook cells</strong>
      {rows
        .filter((r) => r.status !== "equal")
        .map((r, i) => (
          <details key={i}>
            <summary>
              {r.label} · {r.status}
            </summary>
            <pre className="proj-diff-line del">{r.left}</pre>
            <pre className="proj-diff-line add">{r.right}</pre>
          </details>
        ))}
    </div>
  );
}
