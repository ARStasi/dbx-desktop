import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Workspace } from "../../bindings/dbx-desktop";
import {
  buildGroupTree,
  collectAllGroupIds,
  collectAttributeKeys,
  collectGroups,
  collectNodeWorkspaces,
  collectTags,
  DEFAULT_EXPLORER_PREFS,
  effectiveSecurity,
  filterCatalogsByVisibility,
  filterWorkspaces,
  groupLeafName,
  groupWorkspaces,
  inferCloudProvider,
  inlineBadges,
  isSqlBlocked,
  isViewVisible,
  needsSqlConfirm,
  normalizeGroupPath,
  parentGroupPath,
  requiresTypedConfirmation,
  securityPreset,
  shouldShowExplorerSearch,
  shouldShowSessionBar,
  type WorkspaceConnection,
} from "./model.ts";

function makeWs(
  name: string,
  host: string,
  meta: Partial<Workspace["meta"]> = {},
  profile: Partial<Workspace["profile"]> = {},
): Workspace {
  return {
    active: false,
    profile: {
      name,
      host,
      authType: "databricks-cli",
      accountId: "",
      workspaceId: "",
      hasToken: false,
      isAccount: false,
      isDefault: false,
      ...profile,
    },
    meta: {
      nickname: "",
      color: "#2272B4",
      prod: false,
      defaultVolume: "",
      ...meta,
    },
  };
}

describe("workspace security policies", () => {
  it("derives backward-compatible strict defaults from prod=true", () => {
    const sec = effectiveSecurity({ nickname: "Prod", color: "#FF3621", prod: true, defaultVolume: "" });
    assert.equal(sec.level, "strict");
    assert.equal(sec.readOnly, false);
    assert.equal(sec.confirmWrites, true);
    assert.equal(sec.confirmDestructive, "type-name");
    assert.equal(sec.confirmComputeStart, true);
    assert.equal(sec.genieMode, "ask");
    assert.equal(needsSqlConfirm("write", sec), true);
    assert.equal(requiresTypedConfirmation("destructive", sec), true);
    assert.equal(isSqlBlocked("write", sec), false);
  });

  it("blocks writes and forces ask-only Genie in read-only mode", () => {
    const sec = effectiveSecurity({
      nickname: "Audit",
      color: "#00A972",
      prod: false,
      defaultVolume: "",
      security: { ...securityPreset("read-only"), genieMode: "edit" },
    });
    assert.equal(sec.readOnly, true);
    assert.equal(sec.genieMode, "ask");
    assert.equal(isSqlBlocked("read", sec), false);
    assert.equal(isSqlBlocked("write", sec), true);
    assert.equal(isSqlBlocked("destructive", sec), true);
  });

  it("supports custom elevated security without requiring typed confirmation", () => {
    const sec = effectiveSecurity({
      nickname: "QA",
      color: "#FFAB00",
      prod: false,
      defaultVolume: "",
      security: securityPreset("elevated"),
    });
    assert.equal(sec.level, "elevated");
    assert.equal(needsSqlConfirm("write", sec), true);
    assert.equal(requiresTypedConfirmation("destructive", sec), false);
    assert.equal(sec.confirmComputeStart, false);
  });
});

describe("workspace classification, filtering, and grouping", () => {
  const wsList = [
    makeWs("fin-prod", "https://adb-123.azuredatabricks.net", {
      nickname: "Finance Prod",
      prod: true,
      group: "Finance",
      pinned: true,
      tags: ["pii", "critical"],
      attributes: { environment: "prod", domain: "finance", region: "eu-west" },
    }),
    makeWs("fin-dev", "https://dbc-456.cloud.databricks.com", {
      nickname: "Finance Dev",
      group: "Finance",
      tags: ["sandbox"],
      attributes: { environment: "dev", domain: "finance", region: "us-east" },
    }),
    makeWs("ml-gcp", "https://1234.gcp.databricks.com", {
      nickname: "ML Platform",
      group: "Data Science",
      attributes: { environment: "staging", domain: "ml", region: "us-east" },
    }),
    makeWs("archived", "https://dbc-old.cloud.databricks.com", {
      nickname: "Old Workspace",
      hidden: true,
    }),
  ];

  const connections: Record<string, WorkspaceConnection> = {
    "fin-prod": { status: "connected", user: "alice@co.com", error: "", checkedAt: 100 },
    "fin-dev": { status: "disconnected", user: "", error: "", checkedAt: 0 },
    "ml-gcp": { status: "expired", user: "", error: "expired", checkedAt: 50 },
  };

  it("infers cloud provider from hostnames", () => {
    assert.equal(inferCloudProvider("https://adb-123.azuredatabricks.net"), "Azure");
    assert.equal(inferCloudProvider("https://1234.gcp.databricks.com"), "GCP");
    assert.equal(inferCloudProvider("https://dbc-456.cloud.databricks.com"), "AWS");
  });

  it("collects attribute keys, groups, and tags", () => {
    assert.deepEqual(collectGroups(wsList, ["Platform"]), ["Data Science", "Finance", "Platform"]);
    assert.deepEqual(collectTags(wsList), ["critical", "pii", "sandbox"]);
    const keys = collectAttributeKeys(wsList);
    assert.ok(keys.includes("environment"));
    assert.ok(keys.includes("domain"));
    assert.ok(keys.includes("region"));
    assert.ok(keys.includes("cloud"));
  });

  it("filters by search query across attributes, tags, groups, and hides hidden by default", () => {
    const visible = filterWorkspaces(wsList, { query: "", tag: "", statusFilter: "all", showHidden: false }, connections);
    assert.equal(visible.length, 3);

    const byAttr = filterWorkspaces(wsList, { query: "region:eu-west", tag: "", statusFilter: "all", showHidden: false }, connections);
    assert.deepEqual(byAttr.map((w) => w.profile.name), ["fin-prod"]);

    const byCloud = filterWorkspaces(wsList, { query: "gcp", tag: "", statusFilter: "all", showHidden: false }, connections);
    assert.deepEqual(byCloud.map((w) => w.profile.name), ["ml-gcp"]);

    const connected = filterWorkspaces(wsList, { query: "", tag: "", statusFilter: "connected", showHidden: false }, connections);
    assert.deepEqual(connected.map((w) => w.profile.name), ["fin-prod"]);
  });

  it("groups dynamically by custom group, any attribute, cloud, security, or connection status", () => {
    const active = wsList.slice(0, 3);

    const byGroup = groupWorkspaces(active, "group", "name", connections);
    assert.deepEqual(byGroup.map((g) => g.label), ["Data Science", "Finance"]);
    assert.deepEqual(byGroup[1].workspaces.map((w) => w.profile.name), ["fin-prod", "fin-dev"]); // pinned first!

    const byRegion = groupWorkspaces(active, "attr:region", "name", connections);
    assert.deepEqual(byRegion.map((g) => g.label), ["eu-west", "us-east"]);

    const byCloud = groupWorkspaces(active, "attr:cloud", "name", connections);
    assert.deepEqual(byCloud.map((g) => g.label), ["AWS", "Azure", "GCP"]);

    const byStatus = groupWorkspaces(active, "status", "name", connections);
    assert.deepEqual(byStatus.map((g) => g.label), ["Connected", "Needs attention", "Disconnected"]);
  });

  it("omits the currently grouped attribute from inline badges", () => {
    const badges = inlineBadges(wsList[0], ["environment", "region"], "attr:region");
    assert.deepEqual(badges, [{ key: "environment", value: "prod" }]);
    const twoLevel = inlineBadges(wsList[0], ["environment", "domain", "region"], "attr:region", "attr:environment");
    assert.deepEqual(twoLevel, [{ key: "domain", value: "finance" }]);
  });
});

describe("hierarchical group tree and multi-datalake organization", () => {
  const wsList = [
    makeWs("core-prod", "https://adb-1.azuredatabricks.net", {
      nickname: "Core Prod",
      group: "Core Datalake/Prod",
      attributes: { datalake: "Core", environment: "prod" },
    }),
    makeWs("core-dev", "https://adb-2.azuredatabricks.net", {
      nickname: "Core Dev",
      group: "Core Datalake/Dev",
      attributes: { datalake: "Core", environment: "dev" },
    }),
    makeWs("mkt-prod", "https://dbc-3.cloud.databricks.com", {
      nickname: "Marketing Prod",
      group: "Marketing Datalake",
      attributes: { datalake: "Marketing", environment: "prod" },
    }),
    makeWs("sandbox", "https://dbc-4.cloud.databricks.com", {
      nickname: "Personal Sandbox",
    }),
  ];

  const connections: Record<string, WorkspaceConnection> = {
    "core-prod": { status: "connected", user: "a@co.com", error: "", checkedAt: 10 },
    "core-dev": { status: "disconnected", user: "", error: "", checkedAt: 0 },
    "mkt-prod": { status: "connected", user: "a@co.com", error: "", checkedAt: 10 },
    sandbox: { status: "disconnected", user: "", error: "", checkedAt: 0 },
  };

  it("normalizes nested group paths and extracts parent/leaf names", () => {
    assert.equal(normalizeGroupPath(" Core Datalake / Prod / "), "Core Datalake/Prod");
    assert.equal(parentGroupPath("Core Datalake/Prod"), "Core Datalake");
    assert.equal(parentGroupPath("Core Datalake"), "");
    assert.equal(groupLeafName("Core Datalake/Prod"), "Prod");
  });

  it("collects ancestor groups alongside nested paths", () => {
    assert.deepEqual(collectGroups(wsList, ["Empty Lake"]), [
      "Core Datalake",
      "Core Datalake/Dev",
      "Core Datalake/Prod",
      "Empty Lake",
      "Marketing Datalake",
    ]);
  });

  it("builds a nested custom group tree respecting customGroups order and recursive counts", () => {
    const tree = buildGroupTree(wsList, {
      groupBy: "group",
      sortBy: "name",
      connections,
      customGroups: ["Marketing Datalake", "Core Datalake", "Core Datalake/Prod", "Core Datalake/Dev", "Empty Lake"],
      groupColors: { "Core Datalake": "#2272B4" },
    });

    assert.deepEqual(
      tree.map((n) => n.label),
      ["Marketing Datalake", "Core Datalake", "Empty Lake", "Ungrouped"],
    );

    const core = tree[1];
    assert.equal(core.color, "#2272B4");
    assert.equal(core.totalCount, 2);
    assert.equal(core.connectedCount, 1);
    assert.deepEqual(
      core.children.map((c) => c.label),
      ["Prod", "Dev"],
    );
    assert.equal(core.children[0].fullPath, "Core Datalake/Prod");
    assert.equal(collectNodeWorkspaces(core).length, 2);
    assert.ok(collectAllGroupIds(tree).includes("group:core datalake/prod"));

    // hideEmpty prunes empty custom groups when filtering
    const pruned = buildGroupTree(wsList, {
      groupBy: "group",
      sortBy: "name",
      connections,
      customGroups: ["Empty Lake", "Core Datalake"],
      hideEmpty: true,
    });
    assert.equal(
      pruned.some((n) => n.label === "Empty Lake"),
      false,
    );
  });

  it("supports two-level grouping (e.g. Data lake -> Environment) with combined dropPatch", () => {
    const tree = buildGroupTree(wsList.slice(0, 3), {
      groupBy: "attr:datalake",
      subGroupBy: "attr:environment",
      sortBy: "name",
      connections,
    });

    assert.deepEqual(
      tree.map((n) => n.label),
      ["Core", "Marketing"],
    );
    assert.equal(tree[0].workspaces.length, 0);
    assert.deepEqual(
      tree[0].children.map((c) => c.label),
      ["dev", "prod"],
    );
    assert.deepEqual(tree[0].children[1].dropPatch, {
      attrs: { datalake: "Core", environment: "prod" },
    });
    assert.equal(tree[0].totalCount, 2);
    assert.equal(tree[0].connectedCount, 1);
  });
});

describe("per-workspace resource visibility", () => {
  it("combines Databricks capabilities with user hiddenViews", () => {
    const ws = makeWs("dev", "https://dbc.cloud.databricks.com", {
      visibility: { hiddenViews: ["insights", "volumes"] },
    });
    const allowAll = () => true;
    assert.equal(isViewVisible(ws, "overview", allowAll), true);
    assert.equal(isViewVisible(ws, "sql", allowAll), true);
    assert.equal(isViewVisible(ws, "volumes", allowAll), false);
    assert.equal(isViewVisible(ws, "insights", allowAll), false);
    assert.equal(isViewVisible(ws, "sql", () => false), false);
  });

  it("filters catalogs by allowlist, hideSystemCatalogs, and hiddenCatalogs", () => {
    const all = ["main", "finance", "sandbox", "system", "samples"];
    assert.deepEqual(
      filterCatalogsByVisibility(all, [], { hideSystemCatalogs: true, hiddenCatalogs: ["sandbox"] }),
      ["main", "finance"],
    );
    assert.deepEqual(
      filterCatalogsByVisibility(all, ["main", "system", "sandbox"], { hideSystemCatalogs: true }),
      ["main", "sandbox"],
    );
  });
});

describe("simplified explorer defaults and visibility helpers", () => {
  it("defaults to calm single-line rows without subtree or session tabs", () => {
    assert.equal(DEFAULT_EXPLORER_PREFS.showDetails, false);
    assert.equal(DEFAULT_EXPLORER_PREFS.showSubtree, false);
    assert.equal(DEFAULT_EXPLORER_PREFS.showTabs, false);
    assert.equal(DEFAULT_EXPLORER_PREFS.sidebarCollapsed, false);
  });

  it("shows the session tab bar only when explicitly enabled with multiple open workspaces", () => {
    assert.equal(shouldShowSessionBar(1, false), false);
    assert.equal(shouldShowSessionBar(3, false), false);
    assert.equal(shouldShowSessionBar(1, true), false);
    assert.equal(shouldShowSessionBar(2, true), true);
  });

  it("shows explorer search only once 4+ workspaces exist or a filter is active", () => {
    assert.equal(shouldShowExplorerSearch(0, false), false);
    assert.equal(shouldShowExplorerSearch(3, false), false);
    assert.equal(shouldShowExplorerSearch(4, false), true);
    assert.equal(shouldShowExplorerSearch(2, true), true);
  });
});
