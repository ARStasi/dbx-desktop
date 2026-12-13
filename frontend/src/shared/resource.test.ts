import test from "node:test";
import assert from "node:assert/strict";
import { sameIdentity } from "./resource.ts";

test("matching run IDs, aliases, stale principals and unknown workspaces cannot reroute a link", () => {
  const ref = { profile: "A", user: "alice", workspaceId: "101", id: "7" };
  assert.equal(sameIdentity(ref, ref), true);
  for (const patch of [{ profile: "B" }, { workspaceId: "202" }, { user: "bob" }, { authError: "expired" }])
    assert.equal(sameIdentity(ref, { ...ref, ...patch }), false);
  assert.equal(sameIdentity({ ...ref, workspaceId: "" }, { ...ref, workspaceId: "" }), false);
});
