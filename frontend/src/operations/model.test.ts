import test from "node:test";
import assert from "node:assert/strict";
import { coverage, groupAliases, healthRow, period, ranked, reportSummary, selectedIDs, type Alias } from "./model.ts";

const a: Alias = {
  profile: "team",
  workspaceId: "11",
  user: "analyst",
  group: "East",
  tags: ["dev"],
  canOpen: true,
};
const b = { ...a, workspaceId: "22", profile: "backup", group: "West", tags: ["prod"] };
const groups = groupAliases([a, b, { ...a, profile: "duplicate", tags: ["other"] }, { ...b, workspaceId: "" }], ["33"]);
test("deduplicate verified aliases without treating an unverified profile as a target", () => {
  assert.deepEqual([...groups.keys()], ["11", "22", "33"]);
  assert.equal(groups.get("11")?.length, 2);
  assert.deepEqual(groups.get("33"), []);
  assert.deepEqual(selectedIDs(groups, "tag:other"), ["11"]);
  assert.deepEqual(selectedIDs(groups, "group:West"), ["22"]);
});
test("seven complete UTC days across New Year", () => {
  assert.deepEqual(period(7, Date.parse("2026-01-02T19:00:00Z")), { from: "2025-12-26", until: "2026-01-02" });
});
test("rank on failures then underlying query counts, preserve same job ID in both workspaces", () => {
  const reports = {
    usage: [
      { workspace_id: "11", dbus: "80" },
      { workspace_id: "22", dbus: "20" },
      { workspace_id: null, dbus: "100" },
    ],
    jobs: ["11", "22"].map((workspace_id) => ({
      workspace_id,
      failed: "1",
      total: "2",
      job_id: "90",
      run_id: "9007199254740993",
    })),
    queries: [
      { workspace_id: "11", total: "100", failed: "4", p95: "1500" },
      { workspace_id: "22", total: "10", failed: "2", p95: "50" },
      { workspace_id: null, p95: "1400" },
    ],
  };
  const rows = ranked(["11", "22", "11"], reports, "failures");
  assert.deepEqual(
    rows.map((r) => r.id),
    ["22", "11"],
  );
  assert.equal(rows[0].runId, "9007199254740993");
  assert.equal(rows[0].jobId, rows[1].jobId);
  assert.equal(rows[0].rate, 0.2);
  assert.equal(
    rows.reduce((t, r) => t + r.dbus!, 0),
    100,
  );
  assert.equal(healthRow(null, reports).p95, 1400);
  assert.equal(healthRow(null, reports).dbus, 100);
  assert.equal(ranked(["11"], reports, "rate").length, 1);
});
test("missing usage stays unavailable, independent jobs still render", () => {
  const jobs = [{ workspace_id: "11", failed: "0", total: "2", latest: "123" }];
  const rows = ranked(["11", "22"], { jobs }, "failures");
  assert.equal(rows[0].dbus, undefined);
  assert.equal(rows[0].failures, 0);
  assert.equal(rows[1].failures, undefined);
  assert.deepEqual(coverage(["11", "22"], jobs), { count: 1, missing: ["22"], latest: 123 });
});

test("home summary counts only complete coverage, never reports missing failures as zero", () => {
  const ids = ["11", "22"];
  const jobs = {
    at: 2,
    rows: [
      { workspace_id: "11", failed: "1" },
      { workspace_id: "22", failed: "2" },
      { workspace_id: null, failed: "3" },
    ],
  };
  const usage = { at: 3, rows: [{ workspace_id: "11", dbus: "10" }] };
  const queries = {
    at: 5,
    rows: [
      { workspace_id: "11", total: "10" },
      { workspace_id: "22", total: "20" },
    ],
  };
  assert.equal(reportSummary(ids, {}), null);
  assert.deepEqual(reportSummary(ids, { jobs, usage, queries }), { selected: 2, covered: 1, failed: 3, at: 5 });
  assert.deepEqual(reportSummary(ids, { jobs: { ...jobs, truncated: true }, usage, queries }), {
    selected: 2,
    covered: 0,
    failed: null,
    at: 5,
  });
  assert.equal(reportSummary(ids, { usage, queries })?.failed, null);
});
