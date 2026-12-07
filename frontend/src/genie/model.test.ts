import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyStreamEvent,
  emptyThread,
  finishTurn,
  notebookCellSourceFromBlock,
  parseMessageSegments,
  startTurn,
  starterPrompts,
} from "./model.ts";

describe("parseMessageSegments", () => {
  it("splits markdown and fenced code blocks", () => {
    const md = [
      "Here is a query:",
      "```sql",
      "SELECT * FROM main.default.orders LIMIT 10;",
      "```",
      "And a note after.",
    ].join("\n");

    const segs = parseMessageSegments(md);
    assert.equal(segs.length, 3);
    assert.equal(segs[0].kind, "markdown");
    assert.equal(segs[1].kind, "code");
    if (segs[1].kind === "code") {
      assert.equal(segs[1].lang, "sql");
      assert.equal(segs[1].code, "SELECT * FROM main.default.orders LIMIT 10;");
      assert.equal(segs[1].isNotebookSource, false);
    }
    assert.equal(segs[2].kind, "markdown");
  });

  it("detects Databricks notebook source blocks", () => {
    const md = "```python\n# Databricks notebook source\nprint(1)\n# COMMAND ----------\n# MAGIC %sql\n# MAGIC SELECT 1\n```";
    const segs = parseMessageSegments(md);
    assert.equal(segs.length, 1);
    assert.equal(segs[0].kind, "code");
    if (segs[0].kind === "code") {
      assert.equal(segs[0].isNotebookSource, true);
    }
  });
});

describe("notebookCellSourceFromBlock", () => {
  it("prefixes %sql and %md automatically", () => {
    assert.equal(notebookCellSourceFromBlock("sql", "SELECT 1"), "%sql\nSELECT 1");
    assert.equal(notebookCellSourceFromBlock("markdown", "# Title"), "%md\n# Title");
    assert.equal(notebookCellSourceFromBlock("sql", "%sql\nSELECT 1"), "%sql\nSELECT 1");
    assert.equal(notebookCellSourceFromBlock("python", "df.show()"), "df.show()");
  });
});

describe("thread event stream reducer", () => {
  it("tracks threadId, activities, message text, and completion", () => {
    let t = startTurn(emptyThread(), "run-1", "Write a query", 100);
    t = applyStreamEvent(t, { runId: "run-1", kind: "thread", threadId: "thr-9" });
    t = applyStreamEvent(t, {
      runId: "run-1",
      kind: "tool",
      itemId: "cmd-1",
      command: "databricks catalogs list",
      status: "started",
    });
    t = applyStreamEvent(t, {
      runId: "run-1",
      kind: "tool",
      itemId: "cmd-1",
      command: "databricks catalogs list",
      output: "main",
      exitCode: 0,
      status: "completed",
    });
    t = applyStreamEvent(t, {
      runId: "run-1",
      kind: "message",
      text: "Done!",
      status: "completed",
    });
    t = applyStreamEvent(t, {
      runId: "run-1",
      kind: "turn_done",
      inputTokens: 80,
      outputTokens: 20,
    });
    t = finishTurn(t, "run-1", { threadId: "thr-9", finalMessage: "Done!", fileUpdated: true });

    assert.equal(t.threadId, "thr-9");
    assert.equal(t.runningRunId, null);
    assert.equal(t.messages.length, 2);
    const assistant = t.messages[1];
    assert.equal(assistant.status, "done");
    assert.equal(assistant.fileUpdated, true);
    assert.equal(assistant.activities?.length, 1);
    assert.equal(assistant.activities?.[0].status, "completed");
    assert.deepEqual(assistant.tokens, { input: 80, output: 20 });
  });
});

describe("starterPrompts", () => {
  it("prioritizes Fix last error when an error exists", () => {
    const list = starterPrompts("sql", { hasError: true, hasContent: true });
    assert.equal(list[0].label, "Fix last error");
    assert.equal(list[0].emphasis, true);
  });
});
