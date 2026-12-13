import test from "node:test";
import assert from "node:assert/strict";
import { due, scheduledSQLAllowed, observed, sqlReading, type Monitor } from "./alerts.ts";
import { jobUnitCosts } from "./trends.ts";
const base: Monitor = {
  rule: {
    id: "a",
    kind: "job",
    target: "90",
    who: { profile: "a", user: "me", workspaceId: "11" },
    created: 0,
    zone: "UTC",
    minutes: 1,
    notify: true,
  },
  history: [],
};
test("deduplicate replayed attempts and open a separate incident for a later attempt", () => {
  let m = base;
  for (let t = 1; t <= 5; t++) {
    const { next, notify } = observed(m, { at: t, events: [{ event: 1, key: "90:0" }] });
    assert.equal(notify, t === 1);
    m = next;
  }
  assert.equal(m.history.length, 1);
  assert.equal(m.history[0].checked, 5);
  assert.equal(observed(m, { at: 6, events: [{ event: 6, key: "90:1" }] }).next.history.length, 2);
});
test("a gap or manual resolution cannot rearm a budget", () => {
  const spike = [{ event: 1, key: "budget" }];
  let m = observed({ ...base, rule: { ...base.rule, kind: "budget" } }, { at: 1, events: spike }).next;
  m.history[0].status = "resolved";
  m = observed(m, { at: 2, gap: "Offline" }).next;
  assert.equal(observed(m, { at: 3, events: spike }).notify, false);
  m = observed(m, { at: 4, events: [] }).next;
  assert.equal(observed(m, { at: 5, events: spike }).next.history.length, 2);
  assert.equal(sqlReading(m.rule, [], "2026-12-12", true, 12).events, undefined);
});
test("no unit cost when no successful runs", () => {
  const item = jobUnitCosts(
    [{ workspace_id: "11", job_id: "90", dbus: "300" }],
    [{ workspace_id: "11", job_id: "90", outcome: "FAILED" }],
    "dbus",
  )[0];
  assert.equal(item.perRun, 300);
  assert.equal(item.perSuccess, undefined);
});

test("scheduled reports require explicit opt-in, a warehouse and a bounded interval", () => {
  const rule = {
    ...base.rule,
    kind: "deadline" as const,
    warehouse: "wh",
    ids: ["11"],
    minutes: 15,
    goal: { workspace: "11", job: "90", minutes: 3, deadline: "", zone: "UTC", weekdays: false },
  };
  assert.equal(scheduledSQLAllowed(rule), false);
  assert.equal(due({ ...base, rule }, 1), false);
  const opted = { ...rule, scheduledSQL: true };
  assert.equal(scheduledSQLAllowed(opted), true);
  assert.equal(scheduledSQLAllowed({ ...opted, warehouse: "" }), false);
  for (const minutes of [0, 1, 14, 19.1, 1441]) assert.equal(scheduledSQLAllowed({ ...opted, minutes }), false);
  assert.equal(due({ ...base, rule: opted, checked: 1 }, 900000), false);
  assert.equal(due({ ...base, rule: opted, checked: 1 }, 900001), true);
  assert.equal(due({ ...base, checked: 1 }, 60000), false);
});

test("snooze expiry and replay of an evicted attempt never send a second notification", () => {
  const events = Array.from({ length: 111 }, (_, i) => ({ key: "attempt" + i, event: i }));
  const m = observed(base, { at: 111, events }).next;
  assert.equal(m.history.length, 100);
  m.history[0].status = "snoozed";
  m.history[0].snoozedUntil = 120;
  const during = observed(m, { at: 115, events });
  assert.equal(during.notify, false);
  assert.equal(during.next.history[0].status, "snoozed");
  const after = observed(during.next, { at: 125, events });
  assert.equal(after.notify, false);
  assert.equal(after.next.history[0].status, "open");
});

test("only new deadline misses in the selected workspace produce incidents", () => {
  const rule = {
    ...base.rule,
    kind: "deadline" as const,
    created: 2,
    goal: { workspace: "11", job: "90", minutes: 1, deadline: "", zone: "UTC", weekdays: false },
  };
  const job = { workspace_id: "11", job_id: "90", run_id: "7", started: "3", ended: "61004" };
  const reading = sqlReading(rule, [job, { ...job, workspace_id: "22", ended: "80000" }], "2026-12-12", false, 90000);
  assert.equal(reading.source, 61004);
  assert.equal(reading.events?.length, 1);
  assert.equal(sqlReading({ ...rule, created: 70000 }, [job], "2026-12-12", false, 90000).events?.length, 0);
});
