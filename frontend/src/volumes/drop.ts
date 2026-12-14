export type VolumeDropKind = "current" | "folder" | "crumb" | "sidebar";

export interface VolumeDropHover {
  dest: string;
  kind: VolumeDropKind;
}

export interface ParsedVolumeDrop {
  files: string[];
  destDir: string;
}

export interface VolumeDropTargetAttrs {
  "data-file-drop-target": "";
  "data-drop-view": "volumes";
  "data-drop-profile": string;
  "data-drop-dest": string;
  "data-drop-kind": VolumeDropKind;
}

/**
 * Builds the Wails v3 drop-target attributes for a Volumes drop zone.
 * Wails inspects the closest ancestor matching `[data-file-drop-target]` and
 * forwards its attributes to the backend `WindowFilesDropped` handler.
 */
export function volumeDropAttrs(
  profile: string,
  dest: string,
  kind: VolumeDropKind,
): VolumeDropTargetAttrs {
  return {
    "data-file-drop-target": "",
    "data-drop-view": "volumes",
    "data-drop-profile": profile,
    "data-drop-dest": dest,
    "data-drop-kind": kind,
  };
}

/**
 * Extracts a targeted volume drop payload for `profile`.
 * Returns null if the event does not belong to this workspace or has no files.
 */
export function parseVolumeDropEvent(
  data: unknown,
  profile: string,
  fallbackDest: string,
): ParsedVolumeDrop | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as { files?: unknown; profile?: unknown; destDir?: unknown };
  const eventProfile = typeof raw.profile === "string" ? raw.profile : "";
  if (eventProfile && eventProfile !== profile) return null;
  const files = Array.isArray(raw.files)
    ? raw.files.filter((p): p is string => typeof p === "string" && p.length > 0)
    : [];
  if (files.length === 0) return null;
  const rawDest = typeof raw.destDir === "string" ? raw.destDir.trim() : "";
  return {
    files,
    destDir: rawDest || fallbackDest,
  };
}

/**
 * Reads the currently active Wails drop target inside `root`, if any.
 * Wails adds `.file-drop-target-active` to the hovered `[data-file-drop-target]`
 * across macOS, Linux, and Windows.
 */
export function readActiveDropHover(root: Element | null): VolumeDropHover | null {
  if (!root) return null;
  const active = root.classList.contains("file-drop-target-active")
    ? root
    : root.querySelector(".file-drop-target-active");
  if (!active) return null;
  const dest = active.getAttribute("data-drop-dest") ?? "";
  const rawKind = active.getAttribute("data-drop-kind");
  const kind: VolumeDropKind =
    rawKind === "folder" || rawKind === "crumb" || rawKind === "sidebar"
      ? rawKind
      : "current";
  return { dest, kind };
}
