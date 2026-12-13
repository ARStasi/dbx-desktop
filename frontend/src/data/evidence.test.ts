import { test } from "node:test";
import assert from "node:assert/strict";
import { explain, impact, jobUsage, latestProducer, mergeEdges, neighbors, reviewFindings } from "./evidence.ts";

const fixture = () => ({
  policy: true,
  scopes: ["USE_CATALOG", "USE_SCHEMA", "SELECT"].map((p, i) => ({
    owner: "owner",
    kind: ["catalog", "schema", "table"][i],
    name: ["a", "a.b", "a.b.c"][i],
    complete: true,
    authoritative: true,
    fetchedAt: 1,
    grants: [{ principal: "readers", privilege: p, inheritedFrom: i === 2 ? "a.b" : "" }],
  })),
});
const membership = { groups: ["readers"], complete: true, fetchedAt: 2 };
test("inherited SELECT, direct parents, missing prerequisite and unknown directory", () => {
  const report = fixture();
  const steps = explain(report, "user", membership, "SELECT");
  assert.deepEqual(
    steps.map((s) => s.status),
    ["Supported path", "Supported path", "Supported path"],
  );
  assert.match(steps[2].matches[0], /user → readers · SELECT inherited from a.b/);
  report.scopes[1].grants = [];
  assert.equal(explain(report, "user", membership, "SELECT")[1].status, "Missing prerequisite");
  assert.equal(explain(report, "user", undefined, "SELECT")[1].status, "Incomplete evidence");
  report.scopes[1].authoritative = false;
  assert.equal(explain(report, "user", membership, "SELECT")[1].status, "Incomplete evidence");
  assert.equal(explain(report, "user", membership, "USE_CATALOG").length, 1);
  assert.equal(explain(report, "user", membership, "USE_SCHEMA").length, 2);
});
test("denied metadata creates no findings, visible missing keys and unresolved principals deduplicate", () => {
  const report = fixture();
  report.scopes[1].complete = false;
  report.scopes[1].owner = "";
  assert.deepEqual(reviewFindings(report, undefined, ["pii"], false), []);
  assert.deepEqual(reviewFindings(report, [], ["pii", "pii"], true), []);
  assert.deepEqual(reviewFindings(report, ["team = finance"], ["pii", "pii", "team"], false), [
    "Required tag absent · pii",
  ]);
  report.scopes[2].grants[0].principal = "";
  report.scopes[2].grants.push(report.scopes[2].grants[0]);
  assert.equal(reviewFindings(report, [], [], false).length, 1);
});
const edge = (source: string, target: string, time: number, runId = "1") => ({
  source,
  target,
  entity: "JOB",
  entityId: "123",
  runId,
  observedAt: time,
  state: "SUCCESS",
  owner: "owner",
});
test("producer, two consumers, cycle, and repeat observations stay within one graph", () => {
  const rows = mergeEdges([
    edge("raw", "root", 1),
    edge("raw", "root", 2),
    edge("root", "a", 1),
    edge("root", "b", 3),
    edge("a", "root", 5, "2"),
  ]);
  assert.equal(rows.length, 4);
  assert.deepEqual(neighbors(rows, "root", ["root", "a"]), ["b", "raw"]);
  assert.equal(impact(rows, "root").length, 3);
  assert.equal(latestProducer(rows, "root")?.runId, "2");
  assert.equal(
    latestProducer(
      rows.map((r) => ({ ...r, state: "FAILED" })),
      "root",
    ),
    undefined,
  );
  assert.equal(new Set(rows.map((r) => r.entityId)).size, 1);
});

test("three outputs and two attempts count the verified job once", () => {
  const rows = [edge("raw", "a", 1), edge("raw", "b", 2), edge("raw", "c", 3, "2")];
  const summary = jobUsage(rows, { "123": { dbus: "82.5" }, "999": { dbus: "12" } });
  assert.equal(summary.sum, 82.5);
  assert.deepEqual(summary.billed, ["123"]);
  assert.deepEqual(jobUsage(rows, {}).billed, []);
});
