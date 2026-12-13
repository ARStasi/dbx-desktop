import type { Workspace } from "../../bindings/dbx-desktop";
import type {
  ExplorerPrefs,
  SecurityPrefs,
  VisibilityPrefs,
  WorkspaceMeta,
} from "../../bindings/dbx-desktop/internal/settings/models";
import { enabled } from "../shared/features.ts";
import type { Risk } from "../sqlsplit";

export type WorkspaceView = "jobs" | "data" | "overview" | "sql" | "notebooks" | "volumes" | "secrets" | "insights";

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
  { key: "datalake", label: "Data lake / Platform", placeholder: "core-lake, marketing-lake, finance", examples: ["core", "analytics", "finance"] },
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
  subGroupBy: "",
  sortBy: "name",
  density: "comfortable",
  showHost: true,
  showStatus: true,
  showAuth: false,
  badgeAttributes: [],
  collapsedGroups: [],
  customGroups: [],
  groupColors: {},
  openWorkspaces: [],
  splitProfile: "",
  showHidden: false,
  sidebarWidth: 0,
  sidebarCollapsed: false,
  showSubtree: false,
  showDetails: false,
  showTabs: false,
};

export const DEFAULT_SIDEBAR_WIDTH = 244;
export const EXPLORER_SEARCH_THRESHOLD = 4;

/** Show the top workspace tab bar only when explicitly enabled and 2+ workspaces are open. */
export function shouldShowSessionBar(openCount: number, showTabs: boolean | undefined): boolean {
  return !!showTabs && openCount > 1;
}

/** Keep small workspace lists uncluttered by only showing the sidebar search box once 4+ workspaces exist (or a filter is active). */
export function shouldShowExplorerSearch(workspaceCount: number, hasActiveFilter: boolean): boolean {
  return hasActiveFilter || workspaceCount >= EXPLORER_SEARCH_THRESHOLD;
}

/** Normalizes a slash-separated custom group path (" Core Lake / Prod " -> "Core Lake/Prod"). */
export function normalizeGroupPath(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
    .join("/");
}

/** Returns the parent path of a nested custom group, or "" if top-level. */
export function parentGroupPath(path: string): string {
  const norm = normalizeGroupPath(path);
  const idx = norm.lastIndexOf("/");
  return idx < 0 ? "" : norm.slice(0, idx);
}

/** Returns the final segment name of a group path ("Core Lake/Prod" -> "Prod"). */
export function groupLeafName(path: string): string {
  const norm = normalizeGroupPath(path);
  const idx = norm.lastIndexOf("/");
  return idx < 0 ? norm : norm.slice(idx + 1);
}

/** Looks up a custom group's accent color case-insensitively. */
export function lookupGroupColor(
  groupColors: Record<string, string | undefined> | null | undefined,
  path: string,
): string {
  if (!groupColors || !path) return "";
  if (groupColors[path]) return groupColors[path] ?? "";
  const low = normalizeGroupPath(path).toLowerCase();
  for (const [k, v] of Object.entries(groupColors)) {
    if (v && normalizeGroupPath(k).toLowerCase() === low) return v;
  }
  return "";
}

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
  if (view === "jobs") return enabled("D1") && hasCapability("jobs");
  if (view === "data") return enabled("A1") && hasCapability("data");
  if (view === "sql") return hasCapability("sql");
  if (view === "volumes") return hasCapability("volumes");
  if (view === "secrets") return hasCapability("secrets");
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
  const map = new Map<string, string>();
  const addPath = (raw: string | undefined) => {
    const norm = normalizeGroupPath(raw);
    if (!norm) return;
    const segs = norm.split("/");
    for (let i = 1; i <= segs.length; i++) {
      const prefix = segs.slice(0, i).join("/");
      const k = prefix.toLowerCase();
      if (!map.has(k)) map.set(k, prefix);
    }
  };
  for (const g of customGroups ?? []) {
    addPath(g);
  }
  for (const ws of workspaces) {
    addPath(ws.meta.group);
  }
  return [...map.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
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

export function formatGroupByLabel(mode: string | undefined): string {
  const m = mode || "group";
  if (m === "group") return "Custom groups";
  if (m === "none") return "Flat list";
  if (m === "status") return "Status";
  if (m === "security") return "Security";
  if (m === "auth") return "Auth";
  if (m.startsWith("attr:")) return formatAttributeLabel(m.slice("attr:".length));
  return m;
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

export interface WorkspaceDropPatch {
  group?: string;
  attrs?: Record<string, string>;
}

export interface WorkspaceGroupNode {
  id: string;
  label: string;
  /** Normalized full path for custom group folders (e.g. "Core Datalake/Prod"). */
  fullPath?: string;
  depth: number;
  color?: string;
  workspaces: Workspace[];
  children: WorkspaceGroupNode[];
  totalCount: number;
  connectedCount: number;
  /** Target assignment value when dropping a workspace onto this node. */
  groupValue?: string;
  /** Metadata patch applied when dropping a workspace onto this node. */
  dropPatch?: WorkspaceDropPatch;
  /** True for user-managed custom group folders (supports rename, subgroup, color, reorder, delete). */
  isCustom?: boolean;
  /** True for the "Ungrouped" fallback bucket. */
  isUngrouped?: boolean;
}

export interface GroupTreeOptions {
  groupBy: string;
  subGroupBy?: string;
  sortBy: string;
  connections: Record<string, WorkspaceConnection>;
  customGroups?: string[] | null;
  groupColors?: Record<string, string | undefined> | null;
  /** When true, hide empty custom groups (e.g. while a search filter is active). */
  hideEmpty?: boolean;
}

function mergeDropPatch(parent?: WorkspaceDropPatch, child?: WorkspaceDropPatch): WorkspaceDropPatch | undefined {
  if (!parent && !child) return undefined;
  const out: WorkspaceDropPatch = {};
  if (parent?.group !== undefined) out.group = parent.group;
  if (child?.group !== undefined) out.group = child.group;
  if (parent?.attrs || child?.attrs) {
    out.attrs = { ...(parent?.attrs ?? {}), ...(child?.attrs ?? {}) };
  }
  return out;
}

function finalizeGroupNode(
  node: WorkspaceGroupNode,
  connections: Record<string, WorkspaceConnection>,
): WorkspaceGroupNode {
  let total = node.workspaces.length;
  let connected = node.workspaces.filter((w) => connections[w.profile.name]?.status === "connected").length;
  const children = node.children.map((ch) => {
    const fin = finalizeGroupNode(ch, connections);
    total += fin.totalCount;
    connected += fin.connectedCount;
    return fin;
  });
  return { ...node, children, totalCount: total, connectedCount: connected };
}

function buildFlatBuckets(
  workspaces: Workspace[],
  mode: string,
  sortBy: string,
  connections: Record<string, WorkspaceConnection>,
  idPrefix: string,
  depth: number,
  parentPatch?: WorkspaceDropPatch,
): WorkspaceGroupNode[] {
  const buckets = new Map<
    string,
    { label: string; items: Workspace[]; rank: number; groupValue?: string; dropPatch?: WorkspaceDropPatch }
  >();
  const ensure = (id: string, label: string, rank: number, groupValue?: string, dropPatch?: WorkspaceDropPatch) => {
    let b = buckets.get(id);
    if (!b) {
      b = { label, items: [], rank, groupValue, dropPatch };
      buckets.set(id, b);
    }
    return b;
  };

  for (const ws of workspaces) {
    if (mode === "group") {
      const g = normalizeGroupPath(ws.meta.group);
      if (g) {
        ensure(`${idPrefix}group:${g.toLowerCase()}`, g, 0, g, mergeDropPatch(parentPatch, { group: g })).items.push(ws);
      } else {
        ensure(`${idPrefix}group:__ungrouped__`, "Ungrouped", 1, "", mergeDropPatch(parentPatch, { group: "" })).items.push(ws);
      }
    } else if (mode.startsWith("attr:")) {
      const key = mode.slice("attr:".length);
      const val = workspaceAttribute(ws, key).trim();
      if (val) {
        ensure(
          `${idPrefix}attr:${key}:${val.toLowerCase()}`,
          val,
          0,
          val,
          mergeDropPatch(parentPatch, { attrs: { [key]: val } }),
        ).items.push(ws);
      } else {
        ensure(
          `${idPrefix}attr:${key}:__unset__`,
          `No ${formatAttributeLabel(key).toLowerCase()}`,
          1,
          "",
          mergeDropPatch(parentPatch, { attrs: { [key]: "" } }),
        ).items.push(ws);
      }
    } else if (mode === "security") {
      const sec = effectiveSecurity(ws.meta);
      if (sec.readOnly) ensure(`${idPrefix}sec:read-only`, "Read-only", 0, undefined, parentPatch).items.push(ws);
      else if (sec.level === "strict" || ws.meta.prod) ensure(`${idPrefix}sec:strict`, "Strict / Production", 1, undefined, parentPatch).items.push(ws);
      else if (sec.level === "elevated") ensure(`${idPrefix}sec:elevated`, "Elevated", 2, undefined, parentPatch).items.push(ws);
      else ensure(`${idPrefix}sec:standard`, "Standard", 3, undefined, parentPatch).items.push(ws);
    } else if (mode === "auth") {
      const a = ws.profile.hasToken ? "Plain-text token" : ws.profile.authType === "databricks-cli" ? "OAuth" : ws.profile.authType || "Other";
      ensure(`${idPrefix}auth:${a.toLowerCase()}`, a, 0, undefined, parentPatch).items.push(ws);
    } else if (mode === "status") {
      const st = connections[ws.profile.name]?.status ?? "disconnected";
      if (st === "connected") ensure(`${idPrefix}st:connected`, "Connected", 0, undefined, parentPatch).items.push(ws);
      else if (st === "connecting") ensure(`${idPrefix}st:connecting`, "Connecting", 1, undefined, parentPatch).items.push(ws);
      else if (st === "expired" || st === "error") ensure(`${idPrefix}st:attention`, "Needs attention", 2, undefined, parentPatch).items.push(ws);
      else ensure(`${idPrefix}st:disconnected`, "Disconnected", 3, undefined, parentPatch).items.push(ws);
    }
  }

  return [...buckets.entries()]
    .filter(([, b]) => b.items.length > 0)
    .sort(([, a], [, b]) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
    })
    .map(([id, b]) =>
      finalizeGroupNode(
        {
          id,
          label: b.label,
          depth,
          workspaces: sortWorkspaces(b.items, sortBy),
          children: [],
          totalCount: 0,
          connectedCount: 0,
          groupValue: b.groupValue,
          dropPatch: b.dropPatch,
        },
        connections,
      ),
    );
}

/**
 * Builds a hierarchical tree of workspace groups supporting:
 * - Nested slash-separated custom folders ("Core Datalake/Dev", "Core Datalake/Prod")
 * - Explicit ordering via customGroups
 * - Optional secondary grouping (subGroupBy) for 2-level organization (e.g. Data lake -> Environment)
 */
export function buildGroupTree(workspaces: Workspace[], opts: GroupTreeOptions): WorkspaceGroupNode[] {
  const mode = opts.groupBy || "group";
  const sub = opts.subGroupBy && opts.subGroupBy !== "none" && opts.subGroupBy !== mode ? opts.subGroupBy : "";

  if (mode === "none") {
    return [
      finalizeGroupNode(
        {
          id: "__all__",
          label: "",
          depth: 0,
          workspaces: sortWorkspaces(workspaces, opts.sortBy),
          children: [],
          totalCount: 0,
          connectedCount: 0,
        },
        opts.connections,
      ),
    ];
  }

  if (mode !== "group") {
    const roots = buildFlatBuckets(workspaces, mode, opts.sortBy, opts.connections, "", 0);
    if (!sub) return roots;
    return roots.map((root) => {
      const subNodes = buildFlatBuckets(
        root.workspaces,
        sub,
        opts.sortBy,
        opts.connections,
        `${root.id}::`,
        root.depth + 1,
        root.dropPatch,
      );
      return finalizeGroupNode(
        {
          ...root,
          workspaces: [],
          children: subNodes,
        },
        opts.connections,
      );
    });
  }

  // Custom hierarchical folders mode ("group")
  const orderIndex = new Map<string, number>();
  (opts.customGroups ?? []).forEach((g, idx) => {
    const norm = normalizeGroupPath(g);
    if (norm) {
      const k = norm.toLowerCase();
      if (!orderIndex.has(k)) orderIndex.set(k, idx);
    }
  });

  interface MutableNode {
    id: string;
    label: string;
    fullPath: string;
    depth: number;
    workspaces: Workspace[];
    childrenMap: Map<string, MutableNode>;
  }

  const topMap = new Map<string, MutableNode>();
  const ungrouped: Workspace[] = [];

  const ensurePath = (rawPath: string): MutableNode | null => {
    const norm = normalizeGroupPath(rawPath);
    if (!norm) return null;
    const segs = norm.split("/");
    let curMap = topMap;
    let curPath = "";
    let node: MutableNode | null = null;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      curPath = curPath ? `${curPath}/${seg}` : seg;
      const key = seg.toLowerCase();
      let existing = curMap.get(key);
      if (!existing) {
        existing = {
          id: `group:${curPath.toLowerCase()}`,
          label: seg,
          fullPath: curPath,
          depth: i,
          workspaces: [],
          childrenMap: new Map(),
        };
        curMap.set(key, existing);
      }
      node = existing;
      curMap = existing.childrenMap;
    }
    return node;
  };

  for (const g of opts.customGroups ?? []) {
    ensurePath(g);
  }
  for (const ws of workspaces) {
    const g = normalizeGroupPath(ws.meta.group);
    if (g) {
      const node = ensurePath(g);
      node?.workspaces.push(ws);
    } else {
      ungrouped.push(ws);
    }
  }

  // If no custom groups exist and no workspace is grouped, render a clean flat list.
  if (topMap.size === 0) {
    return [
      finalizeGroupNode(
        {
          id: "__all__",
          label: "",
          depth: 0,
          workspaces: sortWorkspaces(ungrouped, opts.sortBy),
          children: [],
          totalCount: 0,
          connectedCount: 0,
        },
        opts.connections,
      ),
    ];
  }

  const sortSiblings = (nodes: MutableNode[]): MutableNode[] => {
    return [...nodes].sort((a, b) => {
      const oa = orderIndex.get(a.fullPath.toLowerCase());
      const ob = orderIndex.get(b.fullPath.toLowerCase());
      if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
      if (oa !== undefined && ob === undefined) return -1;
      if (oa === undefined && ob !== undefined) return 1;
      return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
    });
  };

  const toTreeNode = (m: MutableNode): WorkspaceGroupNode => {
    const customChildren = sortSiblings([...m.childrenMap.values()]).map(toTreeNode);
    const sortedWs = sortWorkspaces(m.workspaces, opts.sortBy);
    const dropPatch: WorkspaceDropPatch = { group: m.fullPath };

    let finalWs = sortedWs;
    let finalChildren = customChildren;

    if (sub && sortedWs.length > 0) {
      const subNodes = buildFlatBuckets(
        sortedWs,
        sub,
        opts.sortBy,
        opts.connections,
        `${m.id}::`,
        m.depth + 1,
        dropPatch,
      );
      finalWs = [];
      finalChildren = [...customChildren, ...subNodes];
    }

    return finalizeGroupNode(
      {
        id: m.id,
        label: m.label,
        fullPath: m.fullPath,
        depth: m.depth,
        color: lookupGroupColor(opts.groupColors, m.fullPath) || undefined,
        workspaces: finalWs,
        children: finalChildren,
        totalCount: 0,
        connectedCount: 0,
        groupValue: m.fullPath,
        dropPatch,
        isCustom: true,
      },
      opts.connections,
    );
  };

  const pruneEmpty = (nodes: WorkspaceGroupNode[]): WorkspaceGroupNode[] => {
    if (!opts.hideEmpty) return nodes;
    return nodes
      .map((n) => ({ ...n, children: pruneEmpty(n.children) }))
      .filter((n) => n.totalCount > 0);
  };

  const result = pruneEmpty(sortSiblings([...topMap.values()]).map(toTreeNode));

  if (ungrouped.length > 0) {
    const ungroupedDrop: WorkspaceDropPatch = { group: "" };
    const ungroupedWs = sortWorkspaces(ungrouped, opts.sortBy);
    const ungroupedChildren = sub
      ? buildFlatBuckets(ungroupedWs, sub, opts.sortBy, opts.connections, "group:__ungrouped__::", 1, ungroupedDrop)
      : [];
    result.push(
      finalizeGroupNode(
        {
          id: "group:__ungrouped__",
          label: "Ungrouped",
          depth: 0,
          workspaces: sub ? [] : ungroupedWs,
          children: ungroupedChildren,
          totalCount: 0,
          connectedCount: 0,
          groupValue: "",
          dropPatch: ungroupedDrop,
          isUngrouped: true,
        },
        opts.connections,
      ),
    );
  }

  return result;
}

/** Collects every collapsible group ID across a group tree. */
export function collectAllGroupIds(nodes: WorkspaceGroupNode[]): string[] {
  const ids: string[] = [];
  const walk = (list: WorkspaceGroupNode[]) => {
    for (const n of list) {
      if (n.label) ids.push(n.id);
      if (n.children.length > 0) walk(n.children);
    }
  };
  walk(nodes);
  return ids;
}

/** Collects all workspaces inside a group node and all its nested subgroups. */
export function collectNodeWorkspaces(node: WorkspaceGroupNode): Workspace[] {
  const out: Workspace[] = [...node.workspaces];
  for (const ch of node.children) {
    out.push(...collectNodeWorkspaces(ch));
  }
  return out;
}

/** Inline classification badges to show on a workspace row (omitting active grouped attributes to reduce clutter). */
export function inlineBadges(
  ws: Workspace,
  badgeAttributes: string[] | null | undefined,
  groupBy: string,
  subGroupBy?: string,
): { key: string; value: string }[] {
  const skipAttrs = new Set<string>();
  if (groupBy.startsWith("attr:")) skipAttrs.add(groupBy.slice("attr:".length).toLowerCase());
  if (subGroupBy && subGroupBy.startsWith("attr:")) skipAttrs.add(subGroupBy.slice("attr:".length).toLowerCase());
  const out: { key: string; value: string }[] = [];

  if (badgeAttributes && badgeAttributes.length > 0) {
    for (const key of badgeAttributes) {
      if (skipAttrs.has(key.toLowerCase())) continue;
      const val = workspaceAttribute(ws, key).trim();
      if (val) out.push({ key, value: val });
    }
    return out;
  }

  // Auto mode: show up to 2 concise user-defined attributes.
  const entries = Object.entries(ws.meta.attributes ?? {}).filter(
    ([k, v]) => !!v && !skipAttrs.has(k.toLowerCase()),
  );
  for (const [k, v] of entries.slice(0, 2)) {
    if (v) out.push({ key: k, value: v });
  }
  return out;
}
