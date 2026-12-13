import assert from "node:assert/strict";
import { test } from "node:test";
import { fullName, match, rankHits, searchMetadata, starter, type Progress } from "./search.ts";

const table = {
  location: { catalog: "main", schema: "new", table: "activity" },
  owner: "pat",
  kind: "MANAGED",
  comment: "customer activity",
  columns: [{ name: "customer_id", comment: "business key" }],
};
const options = { catalogs: ["main"], term: "customer_id", kind: "", schema: "", owner: "", tags: false };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("exact column outranks table prefix and descriptions, with match reason", () => {
  const hits = rankHits([
    match({ ...table, location: { ...table.location, table: "customer_log" } }, "customer"),
    match(table, "customer"),
    match({ ...table, columns: [] }, "customer"),
    match({ ...table, columns: [{ name: "customer", comment: "" }] }, "customer"),
  ]);
  assert.deepEqual(
    hits.map((h) => h.rank),
    [0, 1, 1, 3],
  );
  assert.equal(hits[0].column, "customer");
  assert.equal(match(table, "key").reason, "Comment · customer_id");
  assert.equal(match(table, "billing", ["team = billing"]).reason, "Tag · team = billing");
  assert.equal(
    starter({ catalog: "a b", schema: "from", table: "se`lect" }, 12),
    "SELECT * FROM `a b`.`from`.`se``lect`\nLIMIT 12",
  );
});

test("search unopened schemas, isolate a denied page, retry only that scope", async () => {
  const calls: string[] = [];
  let last: Progress;
  let deny = true;
  const search = searchMetadata(
    options,
    async (scope, token) => {
      calls.push(fullName(scope));
      if (scope.schema === "blocked" && deny) throw new Error("access denied");
      if (!scope.schema) return token ? { names: ["new", "blocked"] } : { names: [], next: "more" };
      return { tables: scope.schema === "new" ? [table] : [] };
    },
    (p) => (last = p),
  );
  await tick();
  assert.equal(last.hits.length, 1);
  assert.equal(last.failures.length, 1);
  assert.equal(last.hits[0].column, "customer_id");
  deny = false;
  search.retry(last.failures[0]);
  await tick();
  assert.equal(last.failures.length, 0);
  assert.deepEqual(calls, ["main", "main", "main.new", "main.blocked", "main.blocked"]);
});

test("a cancelled broad search never replaces a later result or starts queued work", async () => {
  let pending = 0,
    cancelled = 0,
    updates = 0;
  let release;
  const delay = new Promise((resolve) => (release = resolve));
  const search = searchMetadata(
    { ...options, catalogs: ["a", "b", "c", "d"] },
    () => {
      pending++;
      return Object.assign(
        delay.then(() => ({ names: ["unseen"] })),
        { cancel: () => cancelled++ },
      );
    },
    () => updates++,
  );
  assert.equal(pending, 3);
  search.cancel();
  release();
  await tick();
  assert.equal(updates, 1);
  assert.equal(cancelled, 3);
  assert.equal(pending, 3);
});
