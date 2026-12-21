import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Events } from "@wailsio/runtime";
import { GenieService } from "../../bindings/dbx-desktop";
import type { DoctorSummary, Info as GenieInfo, StreamEvent } from "../../bindings/dbx-desktop/internal/geniecli/models";
import { errorText } from "../lib";
import { Markdown } from "../notebook/Markdown";
import "./genie.css";
import {
  applyStreamEvent,
  emptyThread,
  finishTurn,
  parseMessageSegments,
  startTurn,
  starterPrompts,
  type GenieMode,
  type GenieSurface,
  type GenieThread,
} from "./model";

export interface GenieRunContext {
  filePath: string;
  fileName: string;
  selection?: string;
  activeContent?: string;
  warehouseName?: string;
  computeName?: string;
  cellIndex?: number;
  cellLanguage?: string;
  cellSource?: string;
  lastError?: string;
}

export interface GenieContextBadge {
  label: string;
  tone?: "default" | "warn" | "err";
  title?: string;
}

export function GenieIcon(props: { className?: string }) {
  return (
    <svg
      className={props.className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M8 1.5L9.7 6.3L14.5 8L9.7 9.7L8 14.5L6.3 9.7L1.5 8L6.3 6.3L8 1.5Z"
        fill="currentColor"
      />
    </svg>
  );
}

const MIN_WIDTH = 300;
const MAX_WIDTH = 640;

const GenieMessageBody = memo(function GenieMessageBody(props: {
  id: string;
  text: string;
  surface: GenieSurface;
  hasSelection?: boolean;
  copiedId: string;
  onInsertCode?: (lang: string, code: string) => void;
  onReplaceCode?: (lang: string, code: string) => void;
  onOpenNewTab?: (code: string) => void;
  onReplaceNotebook?: (source: string) => void;
  onCopy: (id: string, text: string) => void;
}) {
  const { id, text, surface, copiedId, onCopy } = props;
  const segments = useMemo(() => parseMessageSegments(text), [text]);
  return (
    <>
      {segments.map((seg, i) =>
        seg.kind === "markdown" ? (
          <Markdown key={`${id}:md:${i}`} text={seg.text} />
        ) : (
          <div key={`${id}:code:${i}`} className="genie-code">
            <div className="genie-code-bar">
              <span className="genie-code-lang">
                {seg.isNotebookSource ? "Notebook" : seg.lang || (surface === "sql" ? "sql" : "code")}
              </span>
              {surface === "sql" && props.onInsertCode && (
                <button
                  className="btn small"
                  onClick={() => props.onInsertCode?.(seg.lang, seg.code)}
                  title="Insert at cursor"
                >
                  Insert
                </button>
              )}
              {surface === "sql" && props.onReplaceCode && (
                <button
                  className="btn small"
                  onClick={() => props.onReplaceCode?.(seg.lang, seg.code)}
                  title={props.hasSelection ? "Replace selected SQL" : "Replace entire query"}
                >
                  {props.hasSelection ? "Replace selection" : "Replace"}
                </button>
              )}
              {surface === "sql" && props.onOpenNewTab && (
                <button
                  className="btn small"
                  onClick={() => props.onOpenNewTab?.(seg.code)}
                  title="Open in a new scratchpad tab"
                >
                  New tab
                </button>
              )}
              {surface === "notebook" && seg.isNotebookSource && props.onReplaceNotebook && (
                <button
                  className="btn small"
                  onClick={() => props.onReplaceNotebook?.(seg.code)}
                  title="Replace all cells with this notebook"
                >
                  Replace notebook
                </button>
              )}
              {surface === "notebook" && !seg.isNotebookSource && props.onInsertCode && (
                <button
                  className="btn small"
                  onClick={() => props.onInsertCode?.(seg.lang, seg.code)}
                  title="Insert as a new cell below the focused cell"
                >
                  Add cell
                </button>
              )}
              {surface === "notebook" && !seg.isNotebookSource && props.onReplaceCode && (
                <button
                  className="btn small"
                  onClick={() => props.onReplaceCode?.(seg.lang, seg.code)}
                  title="Replace the focused cell"
                >
                  Replace cell
                </button>
              )}
              <button className="btn small" onClick={() => onCopy(`${id}:c:${i}`, seg.code)}>
                {copiedId === `${id}:c:${i}` ? "Copied" : "Copy"}
              </button>
            </div>
            <pre>
              <code>{seg.code}</code>
            </pre>
          </div>
        ),
      )}
    </>
  );
});

export const GeniePanel = memo(function GeniePanel(props: {
  surface: GenieSurface;
  profile: string;
  workspaceName: string;
  isProd: boolean;
  readOnly?: boolean;
  defaultMode?: GenieMode;
  docKey: string;
  fileName: string;
  contextBadges: GenieContextBadge[];
  hasError?: boolean;
  hasSelection?: boolean;
  hasContent?: boolean;
  cellLang?: string;
  queuedPrompt?: { id: string; prompt: string; mode?: GenieMode } | null;
  getContext: (mode: GenieMode) => Promise<GenieRunContext>;
  onFileUpdated: (filePath: string, newContent: string) => void;
  onUndoFileEdit?: (filePath: string, previousContent: string) => void;
  onInsertCode?: (lang: string, code: string) => void;
  onReplaceCode?: (lang: string, code: string) => void;
  onReplaceNotebook?: (code: string) => void;
  onOpenNewTab?: (code: string) => void;
  onClose: () => void;
  onWidthChange?: (width: number) => void;
}) {
  const {
    surface,
    profile,
    workspaceName,
    isProd,
    docKey,
    fileName,
    getContext,
    onFileUpdated,
    onUndoFileEdit,
  } = props;

  const [cli, setCli] = useState<GenieInfo | null>(null);
  const [checkingCli, setCheckingCli] = useState(false);
  const [doctor, setDoctor] = useState<DoctorSummary | null>(null);
  const [doctorErr, setDoctorErr] = useState("");
  const [checkingDoctor, setCheckingDoctor] = useState(false);

  const [mode, setMode] = useState<GenieMode>(() =>
    props.readOnly ? "ask" : props.defaultMode ?? (isProd ? "ask" : "edit"),
  );
  useEffect(() => {
    if (props.readOnly && mode === "edit") setMode("ask");
  }, [props.readOnly, mode]);
  const [threads, setThreads] = useState<Record<string, GenieThread>>({});
  const [undoByDoc, setUndoByDoc] = useState<Record<string, { filePath: string; previous: string; label: string }>>({});
  const [draft, setDraft] = useState("");
  const [copiedId, setCopiedId] = useState("");
  const [resizing, setResizing] = useState(false);

  const threadKey = docKey || "__default__";
  const thread = threads[threadKey] ?? emptyThread();
  const running = thread.runningRunId !== null;
  const undoEntry = undoByDoc[threadKey];

  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  // Maps active runId -> threadKey so events route accurately even across tab switches.
  const runTargets = useRef(new Map<string, string>());
  const lastQueuedId = useRef("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const checkStatus = useCallback(async (refresh: boolean) => {
    setCheckingCli(true);
    try {
      const info = await GenieService.Status(refresh);
      setCli(info);
    } catch {
      // Leave current state visible.
    } finally {
      setCheckingCli(false);
    }
  }, []);

  useEffect(() => {
    checkStatus(false);
  }, [checkStatus]);

  useEffect(() => {
    const queue: { target: string; data: StreamEvent }[] = [];
    let rafId = 0;
    const flush = () => {
      rafId = 0;
      if (queue.length === 0) return;
      const batch = queue.splice(0, queue.length);
      setThreads((all) => {
        let next = all;
        for (const item of batch) {
          const cur = next[item.target] ?? emptyThread();
          next = { ...next, [item.target]: applyStreamEvent(cur, item.data) };
        }
        return next;
      });
    };
    const off = Events.On("genie-event", (ev: { data: unknown }) => {
      const data = ev.data as StreamEvent | undefined;
      if (!data?.runId) return;
      const target = runTargets.current.get(data.runId);
      if (!target) return;
      queue.push({ target, data });
      if (!rafId) rafId = requestAnimationFrame(flush);
    });
    return () => {
      off();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, []);

  // Auto-scroll when messages or streaming text grow.
  const lastMsg = thread.messages[thread.messages.length - 1];
  const scrollTrigger = `${thread.messages.length}:${lastMsg?.text.length ?? 0}:${lastMsg?.activities?.length ?? 0}`;
  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [scrollTrigger, threadKey]);

  const sendPrompt = useCallback(
    async (rawText: string, overrideMode?: GenieMode) => {
      const text = rawText.trim();
      if (!text) return;
      const key = docKey || "__default__";
      if ((threadsRef.current[key]?.runningRunId ?? null) !== null) return;

      const effectiveMode = overrideMode ?? mode;
      const runId = crypto.randomUUID();
      runTargets.current.set(runId, key);

      const existingThreadId = threadsRef.current[key]?.threadId ?? "";
      setThreads((all) => ({
        ...all,
        [key]: startTurn(all[key] ?? emptyThread(), runId, text),
      }));
      setDraft("");

      let ctx: GenieRunContext;
      try {
        ctx = await getContext(effectiveMode);
      } catch (e) {
        runTargets.current.delete(runId);
        setThreads((all) => ({
          ...all,
          [key]: finishTurn(all[key] ?? emptyThread(), runId, { error: errorText(e) }),
        }));
        return;
      }

      const previousContent = ctx.activeContent ?? "";

      try {
        const resp = await GenieService.Run({
          runId,
          profile,
          surface,
          mode: effectiveMode,
          threadId: existingThreadId,
          filePath: ctx.filePath,
          fileName: ctx.fileName,
          prompt: text,
          selection: ctx.selection ?? "",
          activeContent: ctx.activeContent ?? "",
          warehouseName: ctx.warehouseName ?? "",
          computeName: ctx.computeName ?? "",
          cellIndex: ctx.cellIndex ?? 0,
          cellLanguage: ctx.cellLanguage ?? "",
          cellSource: ctx.cellSource ?? "",
          lastError: ctx.lastError ?? "",
          isProd,
        });

        if (resp.fileUpdated && ctx.filePath) {
          setUndoByDoc((u) => ({
            ...u,
            [key]: {
              filePath: ctx.filePath,
              previous: previousContent,
              label: ctx.fileName || fileName || "file",
            },
          }));
          onFileUpdated(ctx.filePath, resp.updatedContent);
        }

        setThreads((all) => ({
          ...all,
          [key]: finishTurn(all[key] ?? emptyThread(), runId, {
            threadId: resp.threadId,
            finalMessage: resp.finalMessage,
            fileUpdated: resp.fileUpdated,
            cancelled: resp.cancelled,
            error: resp.error,
            inputTokens: resp.inputTokens,
            outputTokens: resp.outputTokens,
          }),
        }));
      } catch (e) {
        const msg = errorText(e);
        setThreads((all) => ({
          ...all,
          [key]: finishTurn(all[key] ?? emptyThread(), runId, { error: msg }),
        }));
        if (msg.toLowerCase().includes("not installed")) {
          checkStatus(true);
        }
      } finally {
        runTargets.current.delete(runId);
      }
    },
    [docKey, mode, getContext, profile, surface, isProd, fileName, onFileUpdated, checkStatus],
  );

  // Trigger queued prompts (e.g., "Fix with Genie" clicked from an error box).
  useEffect(() => {
    const q = props.queuedPrompt;
    if (!q || q.id === lastQueuedId.current) return;
    if (!cli?.found || !cli.databricksCliReady || !cli.configured) return;
    lastQueuedId.current = q.id;
    if (q.mode) setMode(q.mode);
    sendPrompt(q.prompt, q.mode);
  }, [props.queuedPrompt, cli?.found, cli?.databricksCliReady, cli?.configured, sendPrompt]);

  const stopRun = () => {
    if (thread.runningRunId) {
      GenieService.Cancel(thread.runningRunId).catch(() => {});
    }
  };

  const resetThread = () => {
    if (running) stopRun();
    setThreads((all) => ({ ...all, [threadKey]: emptyThread() }));
    setUndoByDoc((u) => {
      if (!(threadKey in u)) return u;
      const next = { ...u };
      delete next[threadKey];
      return next;
    });
    inputRef.current?.focus();
  };

  const copyText = (id: string, value: string) => {
    navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId((cur) => (cur === id ? "" : cur)), 1500);
  };

  const runDoctor = async () => {
    setCheckingDoctor(true);
    setDoctorErr("");
    try {
      const res = await GenieService.Doctor(profile);
      setDoctor(res);
    } catch (e) {
      setDoctorErr(errorText(e));
    } finally {
      setCheckingDoctor(false);
    }
  };

  const startResize = (e: React.MouseEvent) => {
    if (!props.onWidthChange) return;
    e.preventDefault();
    let rafId = 0;
    let latest = 0;
    setResizing(true);
    const onMove = (ev: MouseEvent) => {
      latest = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, window.innerWidth - ev.clientX));
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          props.onWidthChange?.(latest);
        });
      }
    };
    const onUp = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
        if (latest) props.onWidthChange?.(latest);
      }
      setResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const starters = useMemo(
    () =>
      starterPrompts(surface, {
        hasError: props.hasError,
        hasSelection: props.hasSelection,
        hasContent: props.hasContent,
        cellLang: props.cellLang,
      }),
    [surface, props.hasError, props.hasSelection, props.hasContent, props.cellLang],
  );

  const cliReady = !!cli?.found && !!cli.databricksCliReady && !!cli.configured;

  return (
    <aside className="genie-pane" aria-label="Genie Code assistant">
      {props.onWidthChange && (
        <div
          className={`genie-resizer${resizing ? " active" : ""}`}
          onMouseDown={startResize}
          title="Drag to resize Genie Code panel"
        />
      )}

      <div className="genie-head">
        <span className="genie-title">
          <GenieIcon className="genie-spark" />
          <span>Genie Code</span>
          {cli?.version && <span className="muted mono" style={{ fontSize: 11 }}>{cli.version}</span>}
        </span>

        {cliReady && (
          <div className="genie-mode" role="group" aria-label="Genie edit mode">
            <button
              type="button"
              aria-pressed={mode === "ask"}
              onClick={() => setMode("ask")}
              title="Read-only sandbox: Genie suggests code blocks for you to insert or replace"
            >
              Ask
            </button>
            <button
              type="button"
              aria-pressed={mode === "edit"}
              disabled={!!props.readOnly}
              onClick={() => !props.readOnly && setMode("edit")}
              title={
                props.readOnly
                  ? "Edit mode is disabled by this workspace's security policy"
                  : "Workspace-write sandbox: Genie can directly edit the active file"
              }
            >
              Edit
            </button>
          </div>
        )}

        {thread.messages.length > 0 && (
          <button className="icon-btn" title="New conversation" aria-label="New conversation" onClick={resetThread}>
            ↺
          </button>
        )}
        <button className="icon-btn" title="Close Genie Code" aria-label="Close Genie Code" onClick={props.onClose}>
          ×
        </button>
      </div>

      {cliReady && (
        <div className="genie-ctx">
          {props.contextBadges.map((b, i) => (
            <span
              key={`${b.label}-${i}`}
              className={`genie-pill${b.tone === "warn" ? " warn" : b.tone === "err" ? " err" : ""}`}
              title={b.title || b.label}
            >
              {b.label}
            </span>
          ))}
          {isProd && mode === "edit" && (
            <span className="genie-pill warn" title="This workspace is marked Production">
              Prod · local edits only
            </span>
          )}
        </div>
      )}

      {undoEntry && onUndoFileEdit && (
        <div className="genie-undo-bar" role="status">
          <span>
            Genie updated <strong className="mono">{undoEntry.label}</strong>
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn small"
              onClick={() => {
                onUndoFileEdit(undoEntry.filePath, undoEntry.previous);
                setUndoByDoc((u) => {
                  const next = { ...u };
                  delete next[threadKey];
                  return next;
                });
              }}
            >
              Undo
            </button>
            <button
              className="link"
              onClick={() =>
                setUndoByDoc((u) => {
                  const next = { ...u };
                  delete next[threadKey];
                  return next;
                })
              }
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      <div className="genie-body" ref={bodyRef}>
        {cli && !cli.found ? (
          <div className="genie-setup">
            <strong>Install Genie Code CLI</strong>
            <p className="muted">
              Genie Code CLI runs locally using your Databricks CLI authentication and Unity Catalog context, with no
              separate model subscription.
            </p>
            {(cli.installHelp ?? []).map((step) => (
              <div key={step.label} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span className="muted" style={{ fontSize: 12 }}>
                  {step.label}
                </span>
                <pre>{step.command}</pre>
                <div className="genie-setup-actions">
                  <button className="btn small" onClick={() => copyText(`install:${step.label}`, step.command)}>
                    {copiedId === `install:${step.label}` ? "Copied" : "Copy command"}
                  </button>
                  <button className="btn small primary" disabled={checkingCli} onClick={() => checkStatus(true)}>
                    {checkingCli ? "Checking…" : "Check again"}
                  </button>
                </div>
              </div>
            ))}
            {!cli.databricksCliReady && (
              <p className="muted" style={{ fontSize: 12 }}>
                Requires Databricks CLI v1.0.0 or newer
                {cli.databricksCliVersion ? ` (found ${cli.databricksCliVersion})` : ""}.
              </p>
            )}
          </div>
        ) : cli && !cli.databricksCliReady ? (
          <div className="genie-setup">
            <strong>Update Databricks CLI to v1.0.0+</strong>
            <p className="muted">
              Genie Code CLI {cli.version} requires Databricks CLI v1.0.0 or newer
              {cli.databricksCliVersion ? ` (found ${cli.databricksCliVersion})` : ""}.
            </p>
            <div className="genie-setup-actions">
              <button className="btn small" disabled={checkingCli} onClick={() => checkStatus(true)}>
                {checkingCli ? "Checking…" : "Check again"}
              </button>
            </div>
          </div>
        ) : cli && !cli.configured ? (
          <div className="genie-setup">
            <strong>Finish Genie Code CLI setup</strong>
            <p className="muted">
              Genie Code CLI {cli.version} is installed, but first-time onboarding has not been completed yet. Run{" "}
              <code className="mono">genie</code> once in your terminal to choose your Databricks profile for model
              access, then come back and click <strong>Check again</strong>.
            </p>
            <pre>genie</pre>
            <div className="genie-setup-actions">
              <button className="btn small" onClick={() => copyText("onboard:genie", "genie")}>
                {copiedId === "onboard:genie" ? "Copied" : "Copy command"}
              </button>
              <button className="btn small primary" disabled={checkingCli} onClick={() => checkStatus(true)}>
                {checkingCli ? "Checking…" : "Check again"}
              </button>
            </div>
          </div>
        ) : thread.messages.length === 0 ? (
          <div className="genie-empty">
            <h3>
              {surface === "sql" ? "Write & debug SQL with Genie" : "Build & debug notebooks with Genie"}
            </h3>
            <p>
              Connected to <strong>{workspaceName}</strong> (<span className="mono">{profile}</span>).{" "}
              {mode === "edit"
                ? `In Edit mode, Genie can update ${fileName || "this file"} directly and you can undo anytime.`
                : "In Ask mode, Genie reads your code and returns ready-to-insert snippets."}
            </p>
            <div className="genie-starters">
              {starters.map((s) => (
                <button
                  key={s.label}
                  className={`genie-starter${s.emphasis ? " emphasis" : ""}`}
                  onClick={() => sendPrompt(s.prompt)}
                  disabled={!cliReady || running}
                >
                  {s.label}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 4 }}>
              <button className="link" onClick={runDoctor} disabled={checkingDoctor || !cliReady}>
                {checkingDoctor ? "Checking Genie health…" : "Run genie doctor"}
              </button>
            </div>
            {doctorErr && <div className="genie-error">{doctorErr}</div>}
            {doctor && (
              <div className="genie-setup" style={{ fontSize: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong>
                    Genie doctor: {doctor.overallStatus || "checked"}
                  </strong>
                  <button className="link" onClick={() => setDoctor(null)}>
                    Hide
                  </button>
                </div>
                {(doctor.checks ?? []).map((c) => (
                  <div key={c.id} style={{ display: "flex", gap: 6, alignItems: "baseline" }}>
                    <span className={c.status === "ok" ? "ok-text" : c.status === "warn" ? "muted" : "bad-text"}>
                      {c.status}
                    </span>
                    <span className="mono">{c.id}</span>
                    <span className="muted">{c.summary}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          thread.messages.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="genie-msg user">
                <div className="genie-bubble">{m.text}</div>
              </div>
            ) : (
              <div key={m.id} className="genie-msg assistant">
                {m.activities && m.activities.length > 0 && (
                  <details className="genie-activities" open={m.status === "streaming"}>
                    <summary>
                      {m.status === "streaming" ? "Working" : "Activity"} · {m.activities.length}{" "}
                      {m.activities.length === 1 ? "step" : "steps"}
                    </summary>
                    <ul className="genie-act-list">
                      {m.activities.map((a) => (
                        <li key={a.id} className="genie-act-item">
                          <div className="genie-act-head">
                            <span
                              className={
                                a.status === "completed"
                                  ? "ok-text"
                                  : a.status === "failed"
                                    ? "bad-text"
                                    : "muted"
                              }
                            >
                              {a.status === "running" ? "…" : a.status === "failed" ? "✕" : "✓"}
                            </span>
                            <span
                              className={`genie-act-label${a.kind === "tool" ? " mono" : ""}`}
                              title={a.label}
                            >
                              {a.label}
                            </span>
                            {a.exitCode !== undefined && a.exitCode !== 0 && (
                              <span className="bad-text mono">exit {a.exitCode}</span>
                            )}
                          </div>
                          {a.detail && <pre className="genie-act-out">{a.detail}</pre>}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}

                {m.text && (
                  <GenieMessageBody
                    id={m.id}
                    text={m.text}
                    surface={surface}
                    hasSelection={props.hasSelection}
                    copiedId={copiedId}
                    onInsertCode={props.onInsertCode}
                    onReplaceCode={props.onReplaceCode}
                    onOpenNewTab={props.onOpenNewTab}
                    onReplaceNotebook={props.onReplaceNotebook}
                    onCopy={copyText}
                  />
                )}

                {m.status === "streaming" && (
                  <div className="genie-status-row">
                    <span className="spinner" aria-hidden="true" />
                    <span>Genie is working…</span>
                  </div>
                )}

                {m.status === "cancelled" && <div className="genie-status-row">Cancelled.</div>}

                {m.error && <div className="genie-error" role="alert">{m.error}</div>}

                {m.status === "done" && (m.fileUpdated || m.tokens) && (
                  <div className="genie-status-row">
                    {m.fileUpdated && <span className="ok-text">Updated {fileName || "file"}</span>}
                    {m.tokens && (
                      <span className="muted">
                        {(m.tokens.input + m.tokens.output).toLocaleString()} tokens
                      </span>
                    )}
                  </div>
                )}
              </div>
            ),
          )
        )}
      </div>

      <form
        className="genie-compose"
        onSubmit={(e) => {
          e.preventDefault();
          sendPrompt(draft);
        }}
      >
        <textarea
          ref={inputRef}
          className="genie-input"
          placeholder={
            !cli?.found
              ? "Install Genie Code CLI above to start…"
              : !cli.configured
                ? "Run `genie` once in your terminal to finish setup…"
                : surface === "sql"
                  ? "Ask Genie to write, explain, or fix SQL… (Enter to send)"
                  : "Ask Genie to write cells, explain code, or fix errors… (Enter to send)"
          }
          value={draft}
          disabled={!cliReady}
          rows={2}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!running && draft.trim()) sendPrompt(draft);
            }
          }}
        />
        <div className="genie-compose-bar">
          <span className="mono" title={`Active profile: ${profile}`}>
            {profile}
          </span>
          <span>·</span>
          <span>{mode === "edit" ? "Edit file" : "Read-only"}</span>
          <span className="toolbar-gap" />
          {running ? (
            <button type="button" className="btn small" onClick={stopRun}>
              Stop
            </button>
          ) : (
            <button type="submit" className="btn small primary" disabled={!cliReady || !draft.trim()}>
              Send
            </button>
          )}
        </div>
      </form>
    </aside>
  );
});
