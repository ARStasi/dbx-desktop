import test from "node:test";
import assert from "node:assert/strict";
import { budget, checkGoal, cohorts, regression, unusual, type Budget } from "./trends.ts";
const params: Budget = {
  metric: "dbus",
  percent: 30,
  floor: 10,
  threshold: 2500,
  product: "",
  allocation: "",
  tag: "team",
};
const rows = Array.from({ length: 10 }, (_, i) =>
  [60, 25, 15].map((v, j) => ({
    workspace_id: "11",
    resource: "job",
    job_id: "2",
    product: "jobs",
    usage_date: "2026-11-" + String(i + 1).padStart(2, "0"),
    dbus: String(v),
    allocation: ["A", "B", null][j],
  })),
).flat();
test("monthly forecast requires complete days and preserves unallocated DBUs", () => {
  const result = budget(rows, ["11"], "2026-11-11", params, false);
  assert.equal(result.forecast, 3000);
  assert.equal(result.actual, 1000);
  assert.deepEqual([...result.byAllocation.values()], [600, 250, 150]);
  assert.equal(result.forecast! - params.threshold, 500);
  assert.equal(budget(rows.slice(0, 18), ["11"], "2026-11-07", params, false).forecast, undefined);
  assert.equal(budget(rows, ["11", "22"], "2026-11-11", params, false).forecast, undefined);
  assert.equal(budget(rows, ["11"], "2026-11-11", params, true).forecast, undefined);
  assert.equal(
    budget(rows, ["11"], "2026-11-11", { ...params, allocation: JSON.stringify("Missing") }, false).complete,
    false,
  );
  const stray = { ...rows[0], dbus: "9000" };
  assert.equal(
    budget(
      [...rows, { ...stray, workspace_id: "99" }, { ...stray, usage_date: "2026-11-11" }],
      ["11"],
      "2026-11-11",
      params,
      false,
    ).actual,
    1000,
  );
  assert.equal(budget([...rows, { ...stray, dbus: null }], ["11"], "2026-11-11", params, false).forecast, undefined);
  const unpriced = budget(
    rows.map((r) => ({ ...r, usd: null, unpriced: "1" })),
    ["11"],
    "2026-11-11",
    { ...params, metric: "usd" },
    false,
  );
  assert.equal(unpriced.dbus, 1000);
  assert.equal(unpriced.forecast, undefined);
});
test("require both comparable weekday thresholds and four observations", () => {
  assert.equal(unusual(145, [95, 105, 100, 100], 30, 10)?.excess, 45);
  assert.equal(unusual(9, [5, 5, 5, 5], 30, 10), undefined);
  assert.equal(unusual(19, [0, 0, 0, 0], 30, 10)?.baseline, 0);
  assert.equal(unusual(50, [], 30, 10), undefined);
});
test("two windows, five successes each, separate wait and execution, disjoint workspaces", () => {
  const five = (v: number) => Array(5).fill(v);
  assert.equal(regression(five(120000), five(180000))?.flag, true);
  assert.equal(regression(five(120000).slice(1), five(180000)), undefined);
  assert.equal(regression(five(10000), five(20000))?.flag, false);
  const query = (day: string, seconds: number) => ({
    workspace_id: "11",
    warehouse_id: "wh",
    fingerprint: "sha",
    duration: String(seconds * 1000),
    ended: String(Date.parse(day)),
    outcome: "FINISHED",
    compute_wait: String((seconds - 120) * 1000),
    execution: "120000",
  });
  const a = query("2026-10-25", 120),
    b = query("2026-11-09", 180);
  const groups = cohorts(
    [...Array(5).fill(a), ...Array(5).fill(b), { ...a, workspace_id: "22" }, { ...a, fingerprint: null }],
    "2026-11-11",
    false,
  );
  assert.equal(groups.excluded, 1);
  assert.equal(groups.items.length, 2);
  assert.equal(groups.items[0].change?.delta, 60000);
  assert.equal(groups.items[0].current.execution, groups.items[0].before.execution);
  assert.equal(groups.items[0].current.compute, 60000);
  assert.equal(groups.items[0].change?.percent, 50);
  assert.equal(
    cohorts(
      [
        { ...a, duration: "oops" },
        { ...a, ended: "0" },
      ],
      "2026-11-11",
      false,
    ).excluded,
    2,
  );
  assert.equal(
    cohorts(
      [
        { ...a, compute_hash: "a" },
        { ...b, compute_hash: "b" },
      ],
      "2026-11-11",
      false,
    ).items[0].differentCompute,
    true,
  );
});
test("deadlines honor daylight saving and excluded weekdays", () => {
  const goal = {
    job: "1",
    workspace: "11",
    deadline: "03:30",
    zone: "America/New_York",
    minutes: 0,
    weekdays: false,
  };
  const start = Date.parse("2026-03-08T06:30:00Z");
  assert.equal(checkGoal(goal, start, start + 3600_000)?.missed, false);
  assert.equal(checkGoal(goal, start, start + 3660_000)?.missed, true);
  assert.equal(checkGoal({ ...goal, weekdays: true }, start, start + 3660_000), undefined);
});
