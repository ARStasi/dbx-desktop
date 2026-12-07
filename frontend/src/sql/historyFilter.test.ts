import assert from "node:assert/strict";
import test from "node:test";
import { filterHistory, formatDuration } from "./historyFilter.ts";

const sample = [
  {
    time: 300,
    statement: "SELECT * FROM sales.orders",
    warehouseId: "wh-1",
    computeName: "Analytics WH",
    status: "SUCCEEDED",
    rowCount: 42,
    durationMs: 320,
    filePath: "/scratch/sales.sql",
    fileName: "sales.sql",
    kind: "sql",
  },
  {
    time: 200,
    statement: "SELECT bad_col FROM sales.orders",
    warehouseId: "wh-1",
    computeName: "Analytics WH",
    status: "FAILED",
    rowCount: 0,
    durationMs: 120,
    error: "UNRESOLVED_COLUMN: bad_col",
    filePath: "/scratch/sales.sql",
    fileName: "sales.sql",
    kind: "sql",
  },
  {
    time: 100,
    statement: "print('hello')",
    warehouseId: "serverless",
    computeName: "Serverless",
    status: "SUCCEEDED",
    rowCount: 0,
    durationMs: 1450,
    filePath: "/scratch/notebooks/demo.py",
    fileName: "demo.py",
    outputPreview: "hello",
    kind: "python",
  },
];

test("filterHistory filters by text across statement, error, compute, and filename", () => {
  assert.equal(filterHistory(sample, { query: "UNRESOLVED_COLUMN", status: "all" }).length, 1);
  assert.equal(filterHistory(sample, { query: "serverless", status: "all" }).length, 1);
  assert.equal(filterHistory(sample, { query: "sales.sql", status: "all" }).length, 2);
});

test("filterHistory filters by status and current file", () => {
  assert.equal(filterHistory(sample, { query: "", status: "failed" }).length, 1);
  assert.equal(filterHistory(sample, { query: "", status: "succeeded" }).length, 2);
  assert.equal(
    filterHistory(sample, { query: "", status: "all", onlyFilePath: "/scratch/sales.sql" }).length,
    2,
  );
  assert.equal(
    filterHistory(sample, { query: "", status: "succeeded", onlyFilePath: "/scratch/sales.sql" }).length,
    1,
  );
});

test("formatDuration formats ms and seconds cleanly", () => {
  assert.equal(formatDuration(0), "");
  assert.equal(formatDuration(450), "450 ms");
  assert.equal(formatDuration(1450), "1.45 s");
  assert.equal(formatDuration(12400), "12.4 s");
});
