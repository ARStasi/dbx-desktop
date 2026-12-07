export type GenieSurface = "sql" | "notebook";
export type GenieMode = "ask" | "edit";

export interface GenieFileChange {
  path: string;
  kind: string;
}

export interface GenieActivity {
  id: string;
  kind: "reasoning" | "tool" | "file_change";
  label: string;
  detail?: string;
  status: "running" | "completed" | "failed";
  exitCode?: number;
  files?: GenieFileChange[];
}

export interface GenieMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  status?: "streaming" | "done" | "error" | "cancelled";
  error?: string;
  activities?: GenieActivity[];
  fileUpdated?: boolean;
  tokens?: { input: number; output: number };
  createdAt: number;
}

export interface GenieThread {
  threadId: string;
  messages: GenieMessage[];
  runningRunId: string | null;
}

export interface StreamEventLike {
  runId: string;
  kind: string;
  threadId?: string;
  itemId?: string;
  text?: string;
  status?: string;
  command?: string;
  output?: string;
  exitCode?: number | null;
  files?: GenieFileChange[] | null;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
}

export type MessageSegment =
  | { kind: "markdown"; text: string }
  | { kind: "code"; lang: string; code: string; isNotebookSource: boolean };

export interface StarterPrompt {
  label: string;
  prompt: string;
  emphasis?: boolean;
}

export function emptyThread(): GenieThread {
  return { threadId: "", messages: [], runningRunId: null };
}

export function startTurn(thread: GenieThread, runId: string, userPrompt: string, now = Date.now()): GenieThread {
  return {
    ...thread,
    runningRunId: runId,
    messages: [
      ...thread.messages,
      { id: `${runId}:u`, role: "user", text: userPrompt, status: "done", createdAt: now },
      { id: runId, role: "assistant", text: "", status: "streaming", activities: [], createdAt: now },
    ],
  };
}

export function applyStreamEvent(thread: GenieThread, ev: StreamEventLike): GenieThread {
  let threadId = thread.threadId;
  if (ev.threadId) threadId = ev.threadId;

  const idx = thread.messages.findIndex((m) => m.id === ev.runId && m.role === "assistant");
  if (idx < 0) {
    return threadId !== thread.threadId ? { ...thread, threadId } : thread;
  }

  const msg = thread.messages[idx];
  const nextMsg: GenieMessage = {
    ...msg,
    activities: msg.activities ? [...msg.activities] : [],
  };
  let runningRunId = thread.runningRunId;

  switch (ev.kind) {
    case "thread":
      break;
    case "message":
      if (ev.text) {
        nextMsg.text = ev.text;
      }
      break;
    case "reasoning":
      upsertActivity(nextMsg.activities!, {
        id: ev.itemId || `r:${nextMsg.activities!.length}`,
        kind: "reasoning",
        label: "Thinking",
        detail: ev.text || "",
        status: ev.status === "completed" ? "completed" : "running",
      });
      break;
    case "tool":
      upsertActivity(nextMsg.activities!, {
        id: ev.itemId || `t:${nextMsg.activities!.length}`,
        kind: "tool",
        label: ev.command || "Running command",
        detail: ev.output || ev.error || "",
        status:
          ev.status === "failed" || (ev.exitCode != null && ev.exitCode !== 0)
            ? "failed"
            : ev.status === "completed"
              ? "completed"
              : "running",
        exitCode: ev.exitCode ?? undefined,
      });
      break;
    case "file_change": {
      const files = ev.files ?? [];
      const names = files.map((f) => f.path.split(/[\\/]/).pop() || f.path);
      upsertActivity(nextMsg.activities!, {
        id: ev.itemId || `f:${nextMsg.activities!.length}`,
        kind: "file_change",
        label: names.length > 0 ? `Edited ${names.join(", ")}` : "Updated files",
        status: ev.status === "failed" ? "failed" : ev.status === "completed" ? "completed" : "running",
        files,
      });
      break;
    }
    case "turn_done":
      if ((ev.inputTokens ?? 0) > 0 || (ev.outputTokens ?? 0) > 0) {
        nextMsg.tokens = {
          input: (nextMsg.tokens?.input ?? 0) + (ev.inputTokens ?? 0),
          output: (nextMsg.tokens?.output ?? 0) + (ev.outputTokens ?? 0),
        };
      }
      break;
    case "error":
      if (ev.error) {
        nextMsg.error = ev.error;
      }
      break;
    case "done":
      if (runningRunId === ev.runId) runningRunId = null;
      if (ev.status === "cancelled") {
        nextMsg.status = "cancelled";
      } else if (ev.status === "failed" || ev.error || nextMsg.error) {
        nextMsg.status = "error";
        if (ev.error) nextMsg.error = ev.error;
      } else {
        nextMsg.status = "done";
      }
      // Mark any still-running activities as completed/failed when the turn ends.
      nextMsg.activities = (nextMsg.activities ?? []).map((a) =>
        a.status === "running" ? { ...a, status: nextMsg.status === "error" ? "failed" : "completed" } : a,
      );
      break;
  }

  const messages = [...thread.messages];
  messages[idx] = nextMsg;
  return { threadId, messages, runningRunId };
}

export function finishTurn(
  thread: GenieThread,
  runId: string,
  res: {
    threadId?: string;
    finalMessage?: string;
    fileUpdated?: boolean;
    cancelled?: boolean;
    error?: string;
    inputTokens?: number;
    outputTokens?: number;
  },
): GenieThread {
  const threadId = res.threadId || thread.threadId;
  const idx = thread.messages.findIndex((m) => m.id === runId && m.role === "assistant");
  if (idx < 0) {
    return {
      ...thread,
      threadId,
      runningRunId: thread.runningRunId === runId ? null : thread.runningRunId,
    };
  }
  const msg = thread.messages[idx];
  const nextMsg: GenieMessage = {
    ...msg,
    text: res.finalMessage || msg.text,
    fileUpdated: res.fileUpdated || msg.fileUpdated,
    error: res.error || msg.error,
    status: res.cancelled ? "cancelled" : res.error || msg.error ? "error" : "done",
    tokens:
      (res.inputTokens ?? 0) > 0 || (res.outputTokens ?? 0) > 0
        ? { input: res.inputTokens ?? 0, output: res.outputTokens ?? 0 }
        : msg.tokens,
    activities: (msg.activities ?? []).map((a) =>
      a.status === "running" ? { ...a, status: res.error ? "failed" : "completed" } : a,
    ),
  };
  const messages = [...thread.messages];
  messages[idx] = nextMsg;
  return {
    threadId,
    messages,
    runningRunId: thread.runningRunId === runId ? null : thread.runningRunId,
  };
}

function upsertActivity(list: GenieActivity[], next: GenieActivity) {
  const i = list.findIndex((a) => a.id === next.id);
  if (i >= 0) {
    list[i] = {
      ...list[i],
      ...next,
      label: next.label || list[i].label,
      detail: next.detail || list[i].detail,
      files: next.files?.length ? next.files : list[i].files,
    };
  } else {
    list.push(next);
  }
}

/**
 * Splits a Markdown response into prose segments and fenced code blocks so code
 * blocks can be rendered with one-click insert/replace actions.
 */
export function parseMessageSegments(text: string): MessageSegment[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: MessageSegment[] = [];
  let mdBuf: string[] = [];
  let i = 0;

  const flushMd = () => {
    const joined = mdBuf.join("\n").trim();
    if (joined) out.push({ kind: "markdown", text: joined });
    mdBuf = [];
  };

  while (i < lines.length) {
    const line = lines[i];
    const open = /^\s*(```+|~~~+)\s*([a-zA-Z0-9_+-]*)\s*$/.exec(line);
    if (!open) {
      mdBuf.push(line);
      i++;
      continue;
    }
    const fenceChar = open[1][0];
    const fenceLen = open[1].length;
    const lang = (open[2] || "").toLowerCase();
    const codeLines: string[] = [];
    i++;
    while (i < lines.length) {
      const closeRe = new RegExp(`^\\s*${fenceChar === "~" ? "~" : "`"}{${fenceLen},}\\s*$`);
      if (closeRe.test(lines[i])) {
        i++;
        break;
      }
      codeLines.push(lines[i]);
      i++;
    }
    flushMd();
    const code = codeLines.join("\n");
    out.push({
      kind: "code",
      lang,
      code,
      isNotebookSource: isNotebookSourceBlock(code),
    });
  }
  flushMd();
  return out;
}

export function isNotebookSourceBlock(code: string): boolean {
  return /(^|\n)# Databricks notebook source(\n|$)/.test(code) || /(^|\n)# COMMAND ----------(\n|$)/.test(code);
}

/**
 * Converts a fenced code block into the cell source format expected by NotebookView.
 */
export function notebookCellSourceFromBlock(lang: string, code: string): string {
  const trimmed = code.replace(/^\n+|\n+$/g, "");
  if (!trimmed) return "";
  if (/^%(sql|md|python|pip)\b/i.test(trimmed)) {
    return trimmed;
  }
  const l = lang.toLowerCase();
  if (l === "sql" || l === "sparksql" || l === "databricks-sql") {
    return `%sql\n${trimmed}`;
  }
  if (l === "md" || l === "markdown") {
    return `%md\n${trimmed}`;
  }
  return trimmed;
}

export function starterPrompts(
  surface: GenieSurface,
  opts: { hasError?: boolean; hasSelection?: boolean; hasContent?: boolean; cellLang?: string },
): StarterPrompt[] {
  const out: StarterPrompt[] = [];
  if (opts.hasError) {
    out.push({
      label: "Fix last error",
      prompt:
        surface === "sql"
          ? "Fix the SQL error from the most recent run and explain what caused it."
          : "Fix the error in the focused cell and explain what caused it.",
      emphasis: true,
    });
  }
  if (surface === "sql") {
    if (opts.hasSelection) {
      out.push({
        label: "Explain selection",
        prompt: "Explain what the selected SQL does step by step.",
      });
      out.push({
        label: "Optimize selection",
        prompt: "Optimize the selected SQL for Databricks SQL readability and performance.",
      });
    } else if (opts.hasContent) {
      out.push({
        label: "Explain this query",
        prompt: "Explain what this SQL query does, including any joins, filters, or aggregations.",
      });
      out.push({
        label: "Optimize query",
        prompt: "Review this SQL query and improve its performance and readability for Databricks SQL.",
      });
    } else {
      out.push({
        label: "Explore my Unity Catalog tables",
        prompt: "Inspect the catalogs and tables available in this workspace and suggest useful starter SQL queries.",
      });
      out.push({
        label: "Write a SQL query…",
        prompt: "Write a Databricks SQL query to summarize recent activity from my tables.",
      });
    }
    out.push({
      label: "Check table schemas",
      prompt: "Check the schemas of the tables referenced here using this workspace's Unity Catalog.",
    });
  } else {
    if (opts.hasContent) {
      out.push({
        label: "Explain focused cell",
        prompt: "Explain what the focused cell does and how it fits into the rest of this notebook.",
      });
      if (opts.cellLang === "sql") {
        out.push({
          label: "Convert cell to PySpark",
          prompt: "Convert the focused %sql cell into clean PySpark DataFrame code.",
        });
      } else {
        out.push({
          label: "Add data exploration cell",
          prompt: "Add a new cell that profiles and visualizes the DataFrame or tables used in this notebook.",
        });
      }
      out.push({
        label: "Document notebook",
        prompt: "Add clear %md Markdown cells documenting each step of this notebook.",
      });
    } else {
      out.push({
        label: "Scaffold PySpark analysis",
        prompt: "Create a starter notebook with Python and %sql cells to explore Unity Catalog tables in this workspace.",
      });
      out.push({
        label: "Explore available tables",
        prompt: "Check which catalogs and tables are available in this workspace and propose a notebook workflow.",
      });
    }
  }
  return out.slice(0, 4);
}
