import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dateInputToMs,
  groupGrantsByPrincipal,
  msToDateInput,
  pythonDbutilsSnippet,
  pythonLocalSdkSnippet,
  secretExpiryState,
  sqlGrantSnippet,
  suggestedEnvVarName,
  suggestedVarName,
} from "./model.ts";

describe("Unity Catalog secrets helpers", () => {
  it("derives valid Python variable and env var names", () => {
    assert.equal(suggestedVarName("openai-api-key"), "openai_api_key");
    assert.equal(suggestedVarName("123-token"), "secret_123_token");
    assert.equal(suggestedEnvVarName("stripe-live-key"), "STRIPE_LIVE_KEY");
  });

  it("formats canonical dbutils and local SDK snippets", () => {
    assert.equal(
      pythonDbutilsSnippet("main", "team_secrets", "openai_api_key"),
      'openai_api_key = dbutils.secrets.get(catalog="main", schema="team_secrets", key="openai_api_key")',
    );
    assert.equal(
      pythonDbutilsSnippet("main", "team_secrets", "openai_api_key", { assignVar: false }),
      'dbutils.secrets.get(catalog="main", schema="team_secrets", key="openai_api_key")',
    );
    const local = pythonLocalSdkSnippet("main", "team_secrets", "openai_api_key", "corp-dev");
    assert.match(local, /WorkspaceClient\(profile="corp-dev"\)/);
    assert.match(local, /\/api\/2\.1\/unity-catalog\/secrets\/main\.team_secrets\.openai_api_key/);
  });

  it("builds GRANT SQL for both secrets and schemas", () => {
    const secSql = sqlGrantSnippet("main", "app", "db_pass", "data-eng", ["read_secret"], true);
    assert.match(secSql, /GRANT USE CATALOG ON CATALOG `main` TO `data-eng`;/);
    assert.match(secSql, /GRANT USE SCHEMA ON SCHEMA `main`\.`app` TO `data-eng`;/);
    assert.match(secSql, /GRANT READ_SECRET ON SECRET `main`\.`app`\.`db_pass` TO `data-eng`;/);

    const schSql = sqlGrantSnippet("main", "app", "", "data-eng", ["CREATE_SECRET", "READ_SECRET"], false);
    assert.equal(schSql, "GRANT CREATE_SECRET, READ_SECRET ON SCHEMA `main`.`app` TO `data-eng`;");
  });

  it("classifies secret expiry states and round-trips date inputs", () => {
    const now = Date.UTC(2026, 5, 1);
    assert.equal(secretExpiryState(0, now), "none");
    assert.equal(secretExpiryState(now - 1000, now), "expired");
    assert.equal(secretExpiryState(now + 5 * 86400_000, now), "soon");
    assert.equal(secretExpiryState(now + 30 * 86400_000, now), "ok");

    const ms = dateInputToMs("2026-12-31");
    assert.equal(msToDateInput(ms), "2026-12-31");
  });

  it("groups direct and inherited UC grants by principal", () => {
    const groups = groupGrantsByPrincipal(
      [{ principal: "alice@corp.com", privilege: "READ_SECRET" }],
      [
        { principal: "alice@corp.com", privilege: "READ_SECRET" },
        {
          principal: "data-eng",
          privilege: "READ_SECRET",
          inherited: true,
          inheritedFromType: "SCHEMA",
          inheritedFromName: "main.team",
        },
      ],
    );
    assert.equal(groups.length, 2);
    assert.deepEqual(groups[0], { principal: "alice@corp.com", direct: ["READ_SECRET"], inherited: [] });
    assert.deepEqual(groups[1], {
      principal: "data-eng",
      direct: [],
      inherited: [{ privilege: "READ_SECRET", fromType: "SCHEMA", fromName: "main.team" }],
    });
  });
});
