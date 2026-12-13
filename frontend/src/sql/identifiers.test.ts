import { test } from "node:test";
import assert from "node:assert/strict";
import { identifierContext, quotedCompletion } from "./identifiers.ts";

test("local aliases use default catalog and schema only in the current statement", () => {
  const sql = "SELECT * FROM private.logs a; SELECT a. FROM `order items` AS a JOIN prod.finance.buyers b ON a.id=b.id";
  const context = identifierContext(sql, sql.indexOf("a. FROM") + 2, "dev", "public");
  assert.deepEqual(context.path, ["a"]);
  assert.deepEqual(context.aliases.get("a"), ["dev", "public", "order items"]);
  assert.deepEqual(context.aliases.get("b"), ["prod", "finance", "buyers"]);
  assert.equal(quotedCompletion("a`b"), "`a``b`");
});

test("ambiguous aliases are never bound to an arbitrary table", () => {
  const sql = "SELECT a. FROM orders a JOIN lineitems a";
  assert.equal(identifierContext(sql, 9, "dev", "public").aliases.size, 0);
});
