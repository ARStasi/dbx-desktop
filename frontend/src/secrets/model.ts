// Pure helpers for Unity Catalog secrets UI, code snippets, and permissions grouping.

export interface SharePreset {
  id: string;
  label: string;
  description: string;
  privileges: string[];
}

export const SECRET_SHARE_PRESETS: SharePreset[] = [
  {
    id: "read",
    label: "Can read",
    description: "Read secret value in notebooks, jobs, and local code (READ_SECRET)",
    privileges: ["READ_SECRET"],
  },
  {
    id: "read-write",
    label: "Can read & rotate",
    description: "Read and update/rotate the secret value (READ_SECRET, WRITE_SECRET)",
    privileges: ["READ_SECRET", "WRITE_SECRET"],
  },
  {
    id: "manage",
    label: "Can manage",
    description: "Full control including granting access to teammates (MANAGE, READ_SECRET)",
    privileges: ["MANAGE", "READ_SECRET"],
  },
];

export const SCHEMA_SHARE_PRESETS: SharePreset[] = [
  {
    id: "team-read",
    label: "Read all secrets in schema",
    description: "Teammates can read every current and future secret here (READ_SECRET)",
    privileges: ["READ_SECRET"],
  },
  {
    id: "team-contribute",
    label: "Create & read secrets",
    description: "Teammates can add new secrets and read shared ones (CREATE_SECRET, READ_SECRET)",
    privileges: ["CREATE_SECRET", "READ_SECRET"],
  },
  {
    id: "team-manage",
    label: "Manage schema secrets",
    description: "Full control over secrets in this schema (MANAGE, CREATE_SECRET, READ_SECRET)",
    privileges: ["MANAGE", "CREATE_SECRET", "READ_SECRET"],
  },
];

export function suggestedVarName(secretName: string): string {
  const cleaned = secretName
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  if (!cleaned) return "secret_value";
  return /^[0-9]/.test(cleaned) ? `secret_${cleaned}` : cleaned;
}

export function suggestedEnvVarName(secretName: string): string {
  return suggestedVarName(secretName).toUpperCase();
}

function pyQuote(s: string): string {
  return JSON.stringify(s);
}

function sqlIdent(s: string): string {
  return "`" + s.replace(/`/g, "``") + "`";
}

/** Canonical Databricks Unity Catalog secret call for Python notebooks & local serverless runs. */
export function pythonDbutilsSnippet(
  catalog: string,
  schema: string,
  key: string,
  opts?: { assignVar?: boolean; varName?: string },
): string {
  const call = `dbutils.secrets.get(catalog=${pyQuote(catalog)}, schema=${pyQuote(schema)}, key=${pyQuote(key)})`;
  if (opts?.assignVar === false) return call;
  const v = (opts?.varName ?? suggestedVarName(key)).trim();
  return v ? `${v} = ${call}` : call;
}

/** Zero-.env Python snippet for local scripts outside notebooks using the developer's Databricks login. */
export function pythonLocalSdkSnippet(catalog: string, schema: string, key: string, profile?: string): string {
  const full = `${catalog}.${schema}.${key}`;
  const v = suggestedVarName(key);
  const clientExpr =
    profile && profile.trim() && profile.trim() !== "DEFAULT"
      ? `WorkspaceClient(profile=${pyQuote(profile.trim())})`
      : "WorkspaceClient()";
  return [
    "from databricks.sdk import WorkspaceClient",
    "",
    `w = ${clientExpr}`,
    `${v} = w.api_client.do("GET", "/api/2.1/unity-catalog/secrets/${encodeURIComponent(full)}", query={"include_value": "true"})["effective_value"]`,
  ].join("\n");
}

/** SQL GRANT statements for sharing a secret (or whole schema) with a principal. */
export function sqlGrantSnippet(
  catalog: string,
  schema: string,
  secretName: string,
  principal: string,
  privileges: string[],
  includeParentUse: boolean,
): string {
  const p = principal.trim() || "team-group-or-user@company.com";
  const privs = [...new Set(privileges.map((x) => x.trim().toUpperCase()).filter(Boolean))];
  const list = privs.length > 0 ? privs : ["READ_SECRET"];
  const lines: string[] = [];
  if (includeParentUse) {
    lines.push(`GRANT USE CATALOG ON CATALOG ${sqlIdent(catalog)} TO ${sqlIdent(p)};`);
    lines.push(`GRANT USE SCHEMA ON SCHEMA ${sqlIdent(catalog)}.${sqlIdent(schema)} TO ${sqlIdent(p)};`);
  }
  if (secretName.trim()) {
    lines.push(
      `GRANT ${list.join(", ")} ON SECRET ${sqlIdent(catalog)}.${sqlIdent(schema)}.${sqlIdent(secretName)} TO ${sqlIdent(p)};`,
    );
  } else {
    lines.push(`GRANT ${list.join(", ")} ON SCHEMA ${sqlIdent(catalog)}.${sqlIdent(schema)} TO ${sqlIdent(p)};`);
  }
  return lines.join("\n");
}

export type ExpiryState = "none" | "ok" | "soon" | "expired";

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

export function secretExpiryState(expireTimeMs: number | undefined, nowMs = Date.now()): ExpiryState {
  if (!expireTimeMs || expireTimeMs <= 0) return "none";
  if (expireTimeMs <= nowMs) return "expired";
  if (expireTimeMs - nowMs <= FOURTEEN_DAYS_MS) return "soon";
  return "ok";
}

export interface GrantLike {
  principal: string;
  privilege: string;
  inherited?: boolean;
  inheritedFromType?: string;
  inheritedFromName?: string;
}

export interface PrincipalGrantGroup {
  principal: string;
  direct: string[];
  inherited: { privilege: string; fromType: string; fromName: string }[];
}

/** Groups direct and effective UC privileges by principal for scannable display. */
export function groupGrantsByPrincipal(direct: GrantLike[], effective: GrantLike[]): PrincipalGrantGroup[] {
  const map = new Map<string, PrincipalGrantGroup>();
  const ensure = (principal: string): PrincipalGrantGroup => {
    let g = map.get(principal);
    if (!g) {
      g = { principal, direct: [], inherited: [] };
      map.set(principal, g);
    }
    return g;
  };

  for (const d of direct) {
    if (!d.principal || !d.privilege) continue;
    const g = ensure(d.principal);
    if (!g.direct.includes(d.privilege)) g.direct.push(d.privilege);
  }
  for (const e of effective) {
    if (!e.principal || !e.privilege) continue;
    const g = ensure(e.principal);
    if (e.inherited || e.inheritedFromName) {
      const fromName = e.inheritedFromName ?? "";
      const fromType = e.inheritedFromType ?? "";
      if (!g.inherited.some((x) => x.privilege === e.privilege && x.fromName === fromName)) {
        g.inherited.push({ privilege: e.privilege, fromType, fromName });
      }
    } else if (!g.direct.includes(e.privilege)) {
      g.direct.push(e.privilege);
    }
  }

  return [...map.values()].sort((a, b) => a.principal.localeCompare(b.principal, undefined, { sensitivity: "base" }));
}

export function formatDateShort(ms: number | undefined): string {
  if (!ms || ms <= 0) return "—";
  try {
    return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  } catch {
    return "—";
  }
}

export function dateInputToMs(dateStr: string): number {
  const trimmed = dateStr.trim();
  if (!trimmed) return 0;
  const parsed = Date.parse(`${trimmed}T23:59:59Z`);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function msToDateInput(ms: number | undefined): string {
  if (!ms || ms <= 0) return "";
  try {
    return new Date(ms).toISOString().slice(0, 10);
  } catch {
    return "";
  }
}
