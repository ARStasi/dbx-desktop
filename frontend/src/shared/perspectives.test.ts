import test from "node:test";
import assert from "node:assert/strict";
import { pins } from "./perspectives.ts";

test("perspectives cannot enable inaccessible views, Classic preserves existing layout", () => {
  assert.deepEqual(pins("Admin", [], ["jobs"]), ["jobs"]);
  assert.deepEqual(pins("Custom", ["secrets", "data", "data", "jobs"], ["data", "jobs"]), ["data", "jobs"]);
  assert.deepEqual(pins("Classic", [], ["data", "sql"]), []);
});
