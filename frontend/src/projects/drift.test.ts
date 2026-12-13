import test from "node:test";
import assert from "node:assert/strict";
import { compareCells, compareFields, aggregateSQL, redactedDiff } from "./drift.ts";
import { newCell, serializeNotebook } from "../notebook/format.ts";

test("drift is directional and unavailable sources do not imply removals", () => {
  const a = { fields: { "Column / region": "TEXT", "Task / task / dependencies": "1" }, fetchedAt: 1 };
  const b = { fields: { "Task / task / dependencies": "2" }, fetchedAt: 2 };
  assert.deepEqual(
    compareFields(a, b).map((d) => d.status),
    ["source only", "changed"],
  );
  assert.equal(compareFields(b, a)[1].status, "target only");
  assert.equal(compareFields(a, { ...b, error: "denied" })[0].status, "unknown");
  assert.ok(!redactedDiff("table", compareFields(a, b)).includes("region"));
  assert.match(aggregateSQL({ catalog: "cat", schema: "schema", table: "order" }, "a`b"), /COUNT\(DISTINCT `a``b`\)/);
});

test("notebook edits and additions align by stable anchors or fall back", () => {
  const a = newCell("x = 1", "Setup"),
    b = newCell("pass"),
    c = newCell("print(x)");
  const src = serializeNotebook([a, b]),
    tgt = serializeNotebook([{ ...a, source: "x = 2" }, c, b]);
  assert.deepEqual(
    compareCells(src, tgt).map((d) => d.status),
    ["changed", "target only", "equal"],
  );
  assert.equal(compareCells(src, serializeNotebook([a, b, b]))[0].status, "ambiguous");
});
