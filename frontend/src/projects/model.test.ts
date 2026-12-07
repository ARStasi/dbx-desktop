import test from "node:test";
import assert from "node:assert/strict";
import type { Workspace } from "../../bindings/dbx-desktop";
import type { JobTask, StageConfig } from "../../bindings/dbx-desktop/internal/projects/models";
import {
  canDirectDeploy,
  computeTaskLayers,
  needsDeployConfirmation,
  nextStage,
  parseUnifiedDiff,
} from "./model.ts";

function makeWs(name: string, opts?: { prod?: boolean; readOnly?: boolean; level?: string }): Workspace {
  return {
    active: false,
    profile: { name, host: `https://${name}.databricks.net`, authType: "databricks-cli", isDefault: false, isAccount: false },
    meta: {
      nickname: name,
      color: "#ff3621",
      prod: !!opts?.prod,
      defaultVolume: "",
      security: {
        level: opts?.level ?? (opts?.readOnly ? "read-only" : opts?.prod ? "strict" : "standard"),
        readOnly: !!opts?.readOnly,
        confirmWrites: !!opts?.prod,
        confirmDestructive: opts?.prod ? "type-name" : "confirm",
        confirmComputeStart: !!opts?.prod,
        genieMode: opts?.readOnly ? "ask" : "edit",
        highlightBanner: !!opts?.prod,
        customized: !!(opts?.readOnly || opts?.level),
      },
      execution: {},
      visibility: {},
      navigation: {},
    },
  } as unknown as Workspace;
}

const devStage: StageConfig = {
  name: "dev",
  label: "Development",
  target: "dev",
  mode: "development",
  delivery: "direct",
};

const testStage: StageConfig = {
  name: "test",
  label: "Test",
  target: "test",
  mode: "development",
  delivery: "guarded-direct",
};

const prodStage: StageConfig = {
  name: "prod",
  label: "Production",
  target: "prod",
  mode: "production",
  delivery: "pr-gated",
};

test("canDirectDeploy enforces pr-gated stages and read-only workspaces", () => {
  assert.equal(canDirectDeploy(devStage, makeWs("dev")).allowed, true);
  assert.equal(canDirectDeploy(prodStage, makeWs("prod", { prod: true })).allowed, false);
  assert.equal(canDirectDeploy(testStage, makeWs("ro", { readOnly: true })).allowed, false);
  assert.equal(canDirectDeploy(devStage, undefined).allowed, false);
});

test("needsDeployConfirmation requires typed confirmation on production and simple confirmation on guarded-direct", () => {
  assert.deepEqual(needsDeployConfirmation(devStage, makeWs("dev")), { required: false, typed: false });
  assert.deepEqual(needsDeployConfirmation(testStage, makeWs("test")), { required: true, typed: false });
  assert.deepEqual(needsDeployConfirmation(testStage, makeWs("prod", { prod: true })), { required: true, typed: true });
});

test("computeTaskLayers arranges multi-branch Lakeflow Job DAG and handles cycles safely", () => {
  const tasks: JobTask[] = [
    { taskKey: "ingest_a", kind: "notebook" },
    { taskKey: "ingest_b", kind: "sql" },
    { taskKey: "silver", kind: "pipeline", dependsOn: ["ingest_a", "ingest_b"] },
    { taskKey: "gold", kind: "sql", dependsOn: ["silver"] },
  ];
  const layers = computeTaskLayers(tasks);
  assert.equal(layers.length, 3);
  assert.deepEqual(layers[0].map((t) => t.taskKey), ["ingest_a", "ingest_b"]);
  assert.deepEqual(layers[1].map((t) => t.taskKey), ["silver"]);
  assert.deepEqual(layers[2].map((t) => t.taskKey), ["gold"]);

  // Cycle should not infinite-loop
  const cyclic: JobTask[] = [
    { taskKey: "a", kind: "notebook", dependsOn: ["b"] },
    { taskKey: "b", kind: "notebook", dependsOn: ["a"] },
  ];
  assert.equal(computeTaskLayers(cyclic).flat().length, 2);
});

test("parseUnifiedDiff classifies diff lines and nextStage advances stage order", () => {
  const lines = parseUnifiedDiff("--- a/f.sql\n+++ b/f.sql\n@@ -1 +1 @@\n-SELECT 1\n+SELECT 2\n unchanged");
  assert.deepEqual(
    lines.map((l) => l.kind),
    ["meta", "meta", "hunk", "del", "add", "ctx"],
  );
  assert.equal(nextStage([devStage, testStage, prodStage], "dev")?.name, "test");
  assert.equal(nextStage([devStage, testStage, prodStage], "prod"), undefined);
});
