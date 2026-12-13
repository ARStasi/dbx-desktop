import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregationDraft,
  compare,
  fieldLabel,
  initialLayout,
  pivotTable,
  project,
  schemaKey,
  summarize,
  visibleRows,
} from "./explore.ts";

const fields = [
  { name: "region", type: "STRING" },
  { name: "units", type: "BIGINT" },
  { name: "region", type: "STRING" },
];
const rows = [
  ["east", "10", ""],
  ["west", "2", null],
  ["east", null, "a"],
  ["east", "2", "x"],
];
test("typed order, ordinal names, filters and projection leave input intact", () => {
  const l = initialLayout(fields);
  const original = structuredClone(rows);
  l.sort = { col: 1, direction: 1 };
  assert.deepEqual(
    visibleRows(fields, rows, l).map((r) => r?.[1]),
    ["2", "2", "10", null],
  );
  assert.equal(fieldLabel(fields, 2), "region (#3)");
  l.filters[2] = { op: "null", value: "" };
  assert.deepEqual(visibleRows(fields, rows, l), [rows[1]]);
  l.filters[2].op = "empty";
  assert.deepEqual(visibleRows(fields, rows, l), [rows[0]]);
  assert.deepEqual(project(rows, [2, 1])[0], ["", "10"]);
  assert.deepEqual(rows, original);
  assert.equal(compare("9007199254740993", "9007199254740992", fields[1]), 1);
  assert.equal(compare("2026-10-10", "2026-11-01", { name: "d", type: "DATE" }) < 0, true);
  assert.deepEqual(visibleRows(fields, rows, initialLayout(fields)), original);
});
test("pivot totals, average ignoring NULL, category and numeric constraints", () => {
  const v = initialLayout(fields).visual;
  assert.deepEqual(
    summarize(fields, rows, v).points.map((p) => p.y),
    [12, 2],
  );
  assert.deepEqual(
    summarize(fields, rows, { ...v, aggregate: "avg" }).points.map((p) => p.y),
    [6, 2],
  );
  const table = pivotTable(summarize(fields, rows, { ...v, group: 2 }, true).points);
  assert.deepEqual(table.rows[0].cells, [10, null, null, 2]);
  assert.ok(summarize(fields, rows, { ...v, y: 0 }).error);
  assert.match(summarize(fields, rows, { ...v, aggregate: "none" }).error ?? "", /Repeated X/);
  assert.equal(summarize(fields, rows, { ...v, kind: "scatter", x: 1, aggregate: "none" }).points.length, rows.length);
  assert.ok(
    summarize(
      fields,
      Array.from({ length: 101 }, (_, i) => [String(i), "1"]),
      v,
    ).error,
  );
});
test("new drafts quote identifiers and reject ambiguous or limited SQL", () => {
  const v = initialLayout(fields).visual;
  assert.equal(aggregationDraft("select * from t", fields, v), "");
  const cols = [{ name: "a`b", type: "STRING" }, fields[1]];
  assert.match(aggregationDraft("select * from t;", cols, v), /GROUP BY `a``b`/);
  for (const query of ["delete from t", "select 1; delete from t", "select * from t limit 20"])
    assert.equal(aggregationDraft(query, cols, v), "");
  assert.notEqual(schemaKey(cols), schemaKey([cols[0]]));
});
test("10,000 returned rows remain distinguishable from 200 local matches", () => {
  const many = Array.from({ length: 10000 }, (_, i) => [i % 50 ? "other" : "east", String(10000 - i)]);
  const l = initialLayout(fields);
  l.sort = { col: 1, direction: 1 };
  const trial = () => {
    const t = performance.now();
    visibleRows(fields, many, l);
    return performance.now() - t;
  };
  const cold = trial(),
    trials = Array.from({ length: 30 }, trial).sort((a, b) => a - b);
  console.log("10k sort cold / warm p95 ms", cold, trials[28]);
  l.search = "east";
  assert.equal(visibleRows(fields, many, l).length, 200);
  assert.equal(many.length, 10000);
});
