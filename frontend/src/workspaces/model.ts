import type { Workspace } from "../../bindings/dbx-desktop";
import type {
  ExplorerPrefs,
  SecurityPrefs,
  VisibilityPrefs,
  WorkspaceMeta,
} from "../../bindings/dbx-desktop/internal/settings/models";
import type { Risk } from "../sqlsplit";

export type WorkspaceView = "overview" | "sql" | "notebooks" | "volumes" | "insights";

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "expired" | "error";

export interface WorkspaceConnection {
  status: ConnectionStatus;
  user: string;
  error: string;
  checkedAt: number;
}

export type SecurityLevel = "standard" | "elevated" | "strict" | "read-only";
export type DestructiveConfirmMode = "confirm" | "type-name";
export type GeniePolicy = "edit" | "ask" | "disabled";

export interface EffectiveSecurity {
  level: SecurityLevel;
  readOnly: boolean;
  confirmWrites: boolean;
  confirmDestructive: DestructiveConfirmMode;
  confirmComputeStart: boolean;
  genieMode: GeniePolicy;
  highlightBanner: boolean;
  isStrictOrProd: boolean;
}

export interface AttributeSuggestion {
  key: string;
  label: string;
  placeholder: string;
  examples: string[];
}

/** Suggested (never mandatory) classification dimensions for any org model. */
export const ATTRIBUTE_SUGGESTIONS: AttributeSuggestion[] = [
  { key: "environment", label: "Environment", placeholder: "dev, qa, staging, prod", examples: ["dev", "qa", "staging", "prod"] },
  { key: "domain", label: "Business domain", placeholder: "finance, marketing, platform", examples: ["finance", "analytics", "platform", "ml"] },
  { key: "project", label: "Project", placeholder: "lakehouse-v2, customer-360", examples: ["lakehouse", "data-mesh", "bi"] },
  { key: "region", label: "Geography / Region", placeholder: "us-east, eu-west, apac", examples: ["us-east", "us-west", "eu-west", "apac"] },
  { key: "customer", label: "Customer / Tenant", placeholder: "acme, globex, internal", examples: ["internal", "enterprise"] },
  { key: "cloud", label: "Cloud provider", placeholder: "AWS, Azure, GCP", examples: ["AWS", "Azure", "GCP"] },
  { key: "security", label: "Security boundary", placeholder: "hipaa, pci, fedramp, public", examples: ["internal", "confidential", "hipaa", "pci"] },
];

export const SYSTEM_CATALOGS = new Set(["system", "samples", "__databricks_internal"]);

export const DEFAULT_EXPLORER_PREFS: ExplorerPrefs = {
  groupBy: "group",
  sortBy: "name",
  density: "comfortable",
  showHost: true,
  showStatus: true,
  showAuth: false,
  badgeAttributes: [],
  collapsedGroups: [],
  customGroups: [],
  openWorkspaces: [],
  splitProfile: "",
  showHidden: false,
};

/** Infers the cloud provider from a Databricks workspace host URL. */
export function inferCloudProvider(host: string): string {
  const h = (host || "").toLowerCase();
  if (h.includes(".azuredatabricks.net") || h.includes(".databricks.azure.")) return "Azure";
  if (h.includes(".gcp.databricks.com")) return "GCP";
  if (h.includes(".cloud.databricks.com") || h.includes(".databricks.com")) return "AWS";
  return "";
}

/** Returns the effective security configuration for a workspace, keeping full backward compatibility with meta.prod. */
export function effectiveSecurity(meta?: WorkspaceMeta | null): EffectiveSecurity {
  const prod = !!meta?.prod;
  const s = meta?.security;
  if (!s || !s.customized) {
    if (prod) {
      return {
        level: "strict",
        readOnly: false,
        confirmWrites: true,
        confirmDestructive: "type-name",
        confirmComputeStart: true,
        genieMode: "ask",
        highlightBanner: true,
        isStrictOrProd: true,
      };
    }
    return {
      level: "standard",
      readOnly: false,
      confirmWrites: false,
      confirmDestructive: "confirm",
      confirmComputeStart: false,
      genieMode: "edit",
      highlightBanner: false,
      isStrictOrProd: false,
    };
  }

  const readOnly = !!s.readOnly || s.level === "read-only";
  const level: SecurityLevel = readOnly
    ? "read-only"
    : s.level === "strict" || s.level === "elevated" || s.level === "standard"
      ? s.level
      : prod
        ? "strict"
        : "standard";

  const confirmDestructive: DestructiveConfirmMode =
    s.confirmDestructive === "type-name" ? "type-name" : "confirm";

  let genieMode: GeniePolicy =
    s.genieMode === "disabled" || s.genieMode === "ask" || s.genieMode === "edit"
      ? s.genieMode
      : readOnly || level === "strict"
        ? "ask"
        : "edit";
  if (readOnly && genieMode === "edit") {
    genieMode = "ask";
  }

  return {
    level,
    readOnly,
    confirmWrites: readOnly ? true : !!s.confirmWrites,
    confirmDestructive,
    confirmComputeStart: !!s.confirmComputeStart,
    genieMode,
    highlightBanner: !!s.highlightBanner || readOnly || level === "strict",
    isStrictOrProd: prod || level === "strict" || readOnly,
  };
}

/** Builds a SecurityPrefs preset for the configuration dialog. */
export function securityPreset(level: SecurityLevel): SecurityPrefs {
  switch (level) {
    case "read-only":
      return {
        level: "read-only",
        readOnly: true,
        confirmWrites: true,
        confirmDestructive: "type-name",
        confirmComputeStart: true,
        genieMode: "ask",
        highlightBanner: true,
        customized: true,
      };
    case "strict":
      return {
        level: "strict",
        readOnly: false,
        confirmWrites: true,
        confirmDestructive: "type-name",
        confirmComputeStart: true,
        genieMode: "ask",
        highlightBanner: true,
        customized: true,
      };
    case "elevated":
      return {
        level: "elevated",
        readOnly: false,
        confirmWrites: true,
        confirmDestructive: "confirm",
        confirmComputeStart: false,
        genieMode: "ask",
        highlightBanner: false,
        customized: true,
      };
    case "standard":
    default:
      return {
        level: "standard",
        readOnly: false,
        confirmWrites: false,
        confirmDestructive: "confirm",
        confirmComputeStart: false,
        genieMode: "edit",
        highlightBanner: false,
        customized: true,
      };
  }
}

export function isSqlBlocked(risk: Risk, sec: EffectiveSecurity): boolean {
  return sec.readOnly && risk !== "read";
}

export function needsSqlConfirm(risk: Risk, sec: EffectiveSecurity): boolean {
  if (risk === "read") return false;
  if (risk === "destructive") return true;
  return sec.confirmWrites;
}

export function requiresTypedConfirmation(risk: Risk, sec: EffectiveSecurity): boolean {
  return risk === "destructive" && sec.confirmDestructive === "type-name";
}

export function securityBadgeLabel(sec: EffectiveSecurity, prod: boolean): string {
  if (sec.readOnly) return "Read-only";
  if (prod || sec.level === "strict") return "Prod";
  if (sec.level === "elevated") return "Elevated";
  return "";
}

/** Returns whether a workspace view is visible given both Databricks access capabilities and user visibility prefs. */
export function isViewVisible(
  ws: Workspace | undefined,
  view: WorkspaceView,
  hasCapability: (id: string, optIn?: boolean) => boolean,
): boolean {
  if (!ws) return false;
  if (view === "overview") return true;
  const hidden = ws.meta.visibility?.hiddenViews ?? [];
  if (hidden.includes(view)) return false;
  if (view === "sql") return hasCapability("sql");
  if (view === "volumes") return hasCapability("volumes");
  if (view === "insights") return hasCapability("insights", true);
  return true;
}

/** Filters catalogs using both CatalogPrefs.visible allowlist and per-workspace VisibilityPrefs. */
export function filterCatalogsByVisibility(
  catalogs: string[],
  allowlist: string[] | null | undefined,
  visibility?: VisibilityPrefs | null,
): string[] {
  let out = catalogs;
  if (allowlist && allowlist.length > 0) {
    const allowed = new Set(allowlist);
    out = out.filter((c) => allowed.has(c));
  }
  if (visibility?.hideSystemCatalogs) {
    out = out.filter((c) => !SYSTEM_CATALOGS.has(c.toLowerCase()));
  }
  const hidden = visibility?.hiddenCatalogs ?? [];
  if (hidden.length > 0) {
    const hiddenSet = new Set(hidden.map((h) => h.toLowerCase()));
    out = out.filter((c) => !hiddenSet.has(c.toLowerCase()));
  }
  return out;
}

/** Looks up a classification attribute value case-insensitively, falling back to inferred cloud when key is "cloud". */
export function workspaceAttribute(ws: Workspace, key: string): string {
  const attrs = ws.meta.attributes;
  if (attrs) {
    if (attrs[key]) return attrs[key] ?? "";
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(attrs)) {
      if (k.toLowerCase() === lower && v) return v;
    }
  }
  if (key.toLowerCase() === "cloud") {
    return inferCloudProvider(ws.profile.host);
  }
  return "";
}

/** Collects all distinct attribute keys defined across workspaces (preserving clean casing, sorted). */
export function collectAttributeKeys(workspaces: Workspace[]): string[] {
  const map = new Map<string, string>();
  for (const ws of workspaces) {
    for (const [k, v] of Object.entries(ws.meta.attributes ?? {})) {
      if (!k || !v) continue;
      const lower = k.toLowerCase();
      if (!map.has(lower)) map.set(lower, k);
    }
    if (inferCloudProvider(ws.profile.host) && !map.has("cloud")) {
      map.set("cloud", "cloud");
    }
  }
  return [...map.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export function collectGroups(workspaces: Workspace[], customGroups?: string[] | null): string[] {
  const set = new Set<string>();
  for (const g of customGroups ?? []) {
    if (g.trim()) set.add(g.trim());
  }
  for (const ws of workspaces) {
    if (ws.meta.group?.trim()) set.add(ws.meta.group.trim());
  }
  return [...set].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export function collectTags(workspaces: Workspace[]): string[] {
  const map = new Map<string, string>();
  for (const ws of workspaces) {
    for (const t of ws.meta.tags ?? []) {
      const clean = t.trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (!map.has(lower)) map.set(lower, clean);
    }
  }
  return [...map.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export function formatAttributeLabel(key: string): string {
  const preset = ATTRIBUTE_SUGGESTIONS.find((s) => s.key.toLowerCase() === key.toLowerCase());
  if (preset) return preset.label;
  return key.charAt(0).toUpperCase() + key.slice(1).replace(/[_-]+/g, " ");
}

export interface WorkspaceFilter {
  query: string;
  tag: string;
  statusFilter: "all" | "connected" | "pinned";
  showHidden: boolean;
}

export function filterWorkspaces(
  workspaces: Workspace[],
  filter: WorkspaceFilter,
  connections: Record<string, WorkspaceConnection>,
): Workspace[] {
  const q = filter.query.trim().toLowerCase();
  const tagLower = filter.tag.trim().toLowerCase();
  return workspaces.filter((ws) => {
    if (ws.profile.isAccount) return false;
    if (!filter.showHidden && ws.meta.hidden) return false;
    if (filter.statusFilter === "connected" && connections[ws.profile.name]?.status !== "connected") return false;
    if (filter.statusFilter === "pinned" && !ws.meta.pinned) return false;
    if (tagLower) {
      const hasTag = (ws.meta.tags ?? []).some((t) => t.toLowerCase() === tagLower);
      if (!hasTag) return false;
    }
    if (!q) return true;

    const hay: string[] = [
      ws.profile.name,
      ws.meta.nickname,
      ws.profile.host,
      ws.meta.group ?? "",
      ws.meta.description ?? "",
      inferCloudProvider(ws.profile.host),
      ...(ws.meta.tags ?? []),
    ];
    for (const [k, v] of Object.entries(ws.meta.attributes ?? {})) {
      if (v) hay.push(k, v, `${k}:${v}`, `${k}=${v}`);
    }
    return hay.some((part) => part.toLowerCase().includes(q));
  });
}

export interface WorkspaceGroup {
  id: string;
  label: string;
  workspaces: Workspace[];
  /** Non-empty when grouping by custom group so drag-drop can assign directly. */
  groupValue?: string;
}

function wsLabel(ws: Workspace): string {
  return (ws.meta.nickname || ws.profile.name).toLowerCase();
}

export function sortWorkspaces(workspaces: Workspace[], sortBy: string): Workspace[] {
  const list = [...workspaces];
  list.sort((a, b) => {
    // Pinned workspaces always float to top within their group.
    if (!!a.meta.pinned !== !!b.meta.pinned) return a.meta.pinned ? -1 : 1;

    switch (sortBy) {
      case "manual": {
        const oa = a.meta.sortOrder || Number.MAX_SAFE_INTEGER;
        const ob = b.meta.sortOrder || Number.MAX_SAFE_INTEGER;
        if (oa !== ob) return oa - ob;
        return wsLabel(a).localeCompare(wsLabel(b));
      }
      case "recent": {
        const ra = a.meta.navigation?.lastUsedAt || 0;
        const rb = b.meta.navigation?.lastUsedAt || 0;
        if (ra !== rb) return rb - ra;
        return wsLabel(a).localeCompare(wsLabel(b));
      }
      case "host": {
        const ha = a.profile.host.toLowerCase();
        const hb = b.profile.host.toLowerCase();
        if (ha !== hb) return ha.localeCompare(hb);
        return wsLabel(a).localeCompare(wsLabel(b));
      }
      case "name":
      default:
        return wsLabel(a).localeCompare(wsLabel(b));
    }
  });
  return list;
}

export function groupWorkspaces(
  workspaces: Workspace[],
  groupBy: string,
  sortBy: string,
  connections: Record<string, WorkspaceConnection>,
  customGroups?: string[] | null,
): WorkspaceGroup[] {
  const mode = groupBy || "group";

  if (mode === "none") {
    return [{ id: "__all__", label: "", workspaces: sortWorkspaces(workspaces, sortBy) }];
  }

  const buckets = new Map<string, { label: string; items: Workspace[]; rank: number; groupValue?: string }>();
  const ensureBucket = (id: string, label: string, rank: number, groupValue?: string) => {
    let b = buckets.get(id);
    if (!b) {
      b = { label, items: [], rank, groupValue };
      buckets.set(id, b);
    }
    return b;
  };

  if (mode === "group") {
    for (const g of customGroups ?? []) {
      const clean = g.trim();
      if (clean) ensureBucket(`group:${clean.toLowerCase()}`, clean, 0, clean);
    }
  }

  for (const ws of workspaces) {
    if (mode === "group") {
      const g = ws.meta.group?.trim();
      if (g) {
        ensureBucket(`group:${g.toLowerCase()}`, g, 0, g).items.push(ws);
      } else {
        ensureBucket("group:__ungrouped__", "Ungrouped", 1, "").items.push(ws);
      }
    } else if (mode.startsWith("attr:")) {
      const key = mode.slice("attr:".length);
      const val = workspaceAttribute(ws, key).trim();
      if (val) {
        ensureBucket(`attr:${key}:${val.toLowerCase()}`, val, 0, val).items.push(ws);
      } else {
        ensureBucket(`attr:${key}:__unset__`, `No ${formatAttributeLabel(key).toLowerCase()}`, 1, "").items.push(ws);
      }
    } else if (mode === "security") {
      const sec = effectiveSecurity(ws.meta);
      if (sec.readOnly) ensureBucket("sec:read-only", "Read-only", 0).items.push(ws);
      else if (sec.level === "strict" || ws.meta.prod) ensureBucket("sec:strict", "Strict / Production", 1).items.push(ws);
      else if (sec.level === "elevated") ensureBucket("sec:elevated", "Elevated", 2).items.push(ws);
      else ensureBucket("sec:standard", "Standard", 3).items.push(ws);
    } else if (mode === "auth") {
      const a = ws.profile.hasToken ? "Plain-text token" : ws.profile.authType === "databricks-cli" ? "OAuth" : ws.profile.authType || "Other";
      ensureBucket(`auth:${a.toLowerCase()}`, a, 0).items.push(ws);
    } else if (mode === "status") {
      const st = connections[ws.profile.name]?.status ?? "disconnected";
      if (st === "connected") ensureBucket("st:connected", "Connected", 0).items.push(ws);
      else if (st === "connecting") ensureBucket("st:connecting", "Connecting", 1).items.push(ws);
      else if (st === "expired" || st === "error") ensureBucket("st:attention", "Needs attention", 2).items.push(ws);
      else ensureBucket("st:disconnected", "Disconnected", 3).items.push(ws);
    } else {
      ensureBucket("__all__", "", 0).items.push(ws);
    }
  }

  // If grouping by custom group and NO workspace has a group (and no custom groups exist),
  // collapse into a clean flat list without an unnecessary "Ungrouped" header.
  if (mode === "group" && buckets.size === 1 && buckets.has("group:__ungrouped__")) {
    const only = buckets.get("group:__ungrouped__")!;
    return [{ id: "__all__", label: "", workspaces: sortWorkspaces(only.items, sortBy) }];
  }

  return [...buckets.entries()]
    .filter(([, b]) => b.items.length > 0 || (mode === "group" && b.rank === 0))
    .sort(([, a], [, b]) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
    })
    .map(([id, b]) => ({
      id,
      label: b.label,
      workspaces: sortWorkspaces(b.items, sortBy),
      groupValue: b.groupValue,
    }));
}

/** Inline classification badges to show on a workspace row (omitting the active groupBy attribute to reduce clutter). */
export function inlineBadges(
  ws: Workspace,
  badgeAttributes: string[] | null | undefined,
  groupBy: string,
): { key: string; value: string }[] {
  const skipAttr = groupBy.startsWith("attr:") ? groupBy.slice("attr:".length).toLowerCase() : "";
  const out: { key: string; value: string }[] = [];

  if (badgeAttributes && badgeAttributes.length > 0) {
    for (const key of badgeAttributes) {
      if (key.toLowerCase() === skipAttr) continue;
      const val = workspaceAttribute(ws, key).trim();
      if (val) out.push({ key, value: val });
    }
    return out;
  }

  // Auto mode: show up to 2 concise user-defined attributes.
  const entries = Object.entries(ws.meta.attributes ?? {}).filter(
    ([k, v]) => !!v && k.toLowerCase() !== skipAttr,
  );
  for (const [k, v] of entries.slice(0, 2)) {
    if (v) out.push({ key: k, value: v });
  }
  return out;
}
