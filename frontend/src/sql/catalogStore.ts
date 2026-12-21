import { useSyncExternalStore } from "react";
import {
  SQLService,
  VolumeService,
  type TableRef,
  type VolumeEntry,
  type VolumeSummary,
} from "../../bindings/dbx-desktop";
import type { Column } from "../../bindings/dbx-desktop/internal/sqlexec/models";
import { errorText } from "../lib";
import { sortEntries } from "../volumes/paths";
import { pickCurrent, shownCatalogs, type Favorite } from "./catalogs";

export type Load<T> = { state: "idle" | "loading" | "ready" | "error"; items: T[]; error: string };

export const idleLoad: Load<never> = { state: "idle", items: [], error: "" };
export const loadingLoad: Load<never> = { state: "loading", items: [], error: "" };
const readyLoad = <T,>(items: T[] | null | undefined): Load<T> => ({ state: "ready", items: items ?? [], error: "" });
const failedLoad = <T,>(e: unknown): Load<T> => ({ state: "error", items: [], error: errorText(e) });

export type Prefs = { visible: string[]; current: string; favorites: Favorite[] };
export type Section = "fav" | "all";
/** c = catalog, s = schema, t = table/view, v = volume, d = volume directory */
export type NodeKind = "c" | "s" | "t" | "v" | "d";

export const SEP = "\u0001";
export const pathKey = (...parts: string[]) => parts.join(SEP);
/** Open state is kept per section, so expanding a favorite leaves the full list alone. */
export const nodeKey = (section: Section, kind: NodeKind, ...parts: string[]) => [section, kind, ...parts].join(SEP);

export type CatalogSnapshot = {
  all: Load<string>;
  prefs: Prefs;
  prefsLoaded: boolean;
  schemas: Record<string, Load<string>>;
  tables: Record<string, Load<TableRef>>;
  columns: Record<string, Load<Column>>;
  volumes: Record<string, Load<VolumeSummary>>;
  volumeDirs: Record<string, Load<VolumeEntry>>;
  open: Set<string>;
  closedGroups: Set<string>;
  sections: Record<Section, boolean>;
};

type Entry = {
  snapshot: CatalogSnapshot;
  epoch: number;
  primed: boolean;
  listeners: Set<() => void>;
  subscribe: (cb: () => void) => () => void;
};

const entries = new Map<string, Entry>();

function storeKey(profile: string, authEpoch: number): string {
  return `${profile}${SEP}${authEpoch}`;
}

/** Drop all identity epochs and invalidate callbacks still in flight. */
export function purgeCatalogs(profile: string) {
  for (const [key, entry] of entries) {
    if (!key.startsWith(profile + SEP)) continue;
    entry.epoch++;
    entries.delete(key);
    update(entry, initialSnapshot());
  }
}

function initialSnapshot(): CatalogSnapshot {
  return {
    all: idleLoad,
    prefs: { visible: [], current: "", favorites: [] },
    prefsLoaded: false,
    schemas: {},
    tables: {},
    columns: {},
    volumes: {},
    volumeDirs: {},
    open: new Set(),
    closedGroups: new Set(),
    sections: { fav: true, all: true },
  };
}

function getEntry(profile: string, authEpoch: number): Entry {
  const k = storeKey(profile, authEpoch);
  let entry = entries.get(k);
  if (!entry) {
    const listeners = new Set<() => void>();
    entry = {
      snapshot: initialSnapshot(),
      epoch: 0,
      primed: false,
      listeners,
      subscribe(cb: () => void) {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
    };
    entries.set(k, entry);
  }
  return entry;
}

function update(entry: Entry, patch: Partial<CatalogSnapshot>) {
  entry.snapshot = { ...entry.snapshot, ...patch };
  for (const l of entry.listeners) l();
}

export function useCatalogStore(profile: string, authEpoch = 0): CatalogSnapshot {
  const entry = getEntry(profile, authEpoch);
  return useSyncExternalStore(entry.subscribe, () => entry.snapshot);
}

/** Selective hook for views that only care about visible catalog preferences. */
export function useCatalogVisiblePrefs(profile: string, authEpoch = 0): string[] | null {
  const entry = getEntry(profile, authEpoch);
  return useSyncExternalStore(entry.subscribe, () =>
    entry.snapshot.prefsLoaded ? entry.snapshot.prefs.visible : null,
  );
}

/** Loads the workspace's catalogs and saved prefs once (no-op if already loading/ready). */
export function ensureCatalogs(profile: string, authEpoch = 0) {
  const entry = getEntry(profile, authEpoch);
  if (entry.snapshot.all.state !== "idle") return;
  loadCatalogs(profile, entry);
}

/** Reloads catalogs and clears cached children while keeping currently open nodes expanded. */
export function reloadCatalogs(profile: string, authEpoch = 0) {
  const entry = getEntry(profile, authEpoch);
  entry.epoch += 1;
  update(entry, {
    schemas: {},
    tables: {},
    columns: {},
    volumes: {},
    volumeDirs: {},
  });
  loadCatalogs(profile, entry);
}

function loadCatalogs(profile: string, entry: Entry) {
  const e = entry.epoch;
  update(entry, { all: loadingLoad });
  const saved = SQLService.CatalogPrefs(profile).catch(() => ({ visible: [], current: "", favorites: [] }));
  Promise.all([SQLService.ListCatalogs(profile), saved]).then(
    ([items, p]) => {
      if (e !== entry.epoch) return;
      const nextPrefs: Prefs = {
        visible: p.visible ?? [],
        current: p.current ?? "",
        favorites: (p.favorites ?? []).map((f) => (f.schema ? { catalog: f.catalog, schema: f.schema } : { catalog: f.catalog })),
      };
      let nextOpen = entry.snapshot.open;
      if (!entry.primed) {
        entry.primed = true;
        const current = pickCurrent(shownCatalogs(items ?? [], nextPrefs.visible), nextPrefs.current);
        if (current && nextOpen.size === 0) {
          nextOpen = new Set([nodeKey("all", "c", current)]);
        }
      }
      update(entry, {
        prefs: nextPrefs,
        prefsLoaded: true,
        all: readyLoad(items),
        open: nextOpen,
      });
    },
    (err) => {
      if (e !== entry.epoch) return;
      update(entry, { all: failedLoad(err) });
    },
  );
}

export function ensureSchemas(profile: string, authEpoch: number, catalog: string, force = false) {
  const entry = getEntry(profile, authEpoch);
  const existing = entry.snapshot.schemas[catalog];
  if (!force && existing && existing.state !== "idle") return;
  const e = entry.epoch;
  update(entry, { schemas: { ...entry.snapshot.schemas, [catalog]: loadingLoad } });
  SQLService.ListSchemas(profile, catalog).then(
    (x) => e === entry.epoch && update(entry, { schemas: { ...entry.snapshot.schemas, [catalog]: readyLoad(x) } }),
    (err) => e === entry.epoch && update(entry, { schemas: { ...entry.snapshot.schemas, [catalog]: failedLoad(err) } }),
  );
}

export function ensureTables(profile: string, authEpoch: number, catalog: string, schema: string, force = false) {
  const entry = getEntry(profile, authEpoch);
  const k = pathKey(catalog, schema);
  const existing = entry.snapshot.tables[k];
  if (!force && existing && existing.state !== "idle") return;
  const e = entry.epoch;
  update(entry, { tables: { ...entry.snapshot.tables, [k]: loadingLoad } });
  SQLService.ListTables(profile, catalog, schema).then(
    (x) => e === entry.epoch && update(entry, { tables: { ...entry.snapshot.tables, [k]: readyLoad(x) } }),
    (err) => e === entry.epoch && update(entry, { tables: { ...entry.snapshot.tables, [k]: failedLoad(err) } }),
  );
}

export function ensureVolumes(profile: string, authEpoch: number, catalog: string, schema: string, force = false) {
  const entry = getEntry(profile, authEpoch);
  const k = pathKey(catalog, schema);
  const existing = entry.snapshot.volumes[k];
  if (!force && existing && existing.state !== "idle") return;
  const e = entry.epoch;
  update(entry, { volumes: { ...entry.snapshot.volumes, [k]: loadingLoad } });
  VolumeService.ListVolumes(profile, catalog, schema).then(
    (x) => e === entry.epoch && update(entry, { volumes: { ...entry.snapshot.volumes, [k]: readyLoad(x) } }),
    (err) => e === entry.epoch && update(entry, { volumes: { ...entry.snapshot.volumes, [k]: failedLoad(err) } }),
  );
}

export function ensureColumns(
  profile: string,
  authEpoch: number,
  catalog: string,
  schema: string,
  table: string,
  force = false,
) {
  const entry = getEntry(profile, authEpoch);
  const k = pathKey(catalog, schema, table);
  const existing = entry.snapshot.columns[k];
  if (!force && existing && existing.state !== "idle") return;
  const e = entry.epoch;
  update(entry, { columns: { ...entry.snapshot.columns, [k]: loadingLoad } });
  SQLService.TableColumns(profile, [catalog, schema, table].join(".")).then(
    (x) => e === entry.epoch && update(entry, { columns: { ...entry.snapshot.columns, [k]: readyLoad(x) } }),
    (err) => e === entry.epoch && update(entry, { columns: { ...entry.snapshot.columns, [k]: failedLoad(err) } }),
  );
}

export function ensureVolumeDir(profile: string, authEpoch: number, dirPath: string, force = false) {
  const entry = getEntry(profile, authEpoch);
  const existing = entry.snapshot.volumeDirs[dirPath];
  if (!force && existing && existing.state !== "idle") return;
  const e = entry.epoch;
  update(entry, { volumeDirs: { ...entry.snapshot.volumeDirs, [dirPath]: loadingLoad } });
  VolumeService.ListDir(profile, dirPath).then(
    (x) =>
      e === entry.epoch &&
      update(entry, {
        volumeDirs: { ...entry.snapshot.volumeDirs, [dirPath]: readyLoad(sortEntries(x ?? [], "name", "asc")) },
      }),
    (err) =>
      e === entry.epoch &&
      update(entry, { volumeDirs: { ...entry.snapshot.volumeDirs, [dirPath]: failedLoad(err) } }),
  );
}

export function fetchNodeChildren(
  profile: string,
  authEpoch: number,
  kind: NodeKind,
  parts: string[],
  includeVolumes: boolean,
  force = false,
) {
  if (kind === "c") {
    ensureSchemas(profile, authEpoch, parts[0], force);
  } else if (kind === "s") {
    ensureTables(profile, authEpoch, parts[0], parts[1], force);
    if (includeVolumes) ensureVolumes(profile, authEpoch, parts[0], parts[1], force);
  } else if (kind === "t") {
    ensureColumns(profile, authEpoch, parts[0], parts[1], parts[2], force);
  } else if (kind === "v" || kind === "d") {
    ensureVolumeDir(profile, authEpoch, parts[0], force);
  }
}

export function toggleNode(profile: string, authEpoch: number, key: string, includeVolumes: boolean) {
  const entry = getEntry(profile, authEpoch);
  const [, kind, ...parts] = key.split(SEP) as [Section, NodeKind, ...string[]];
  const opening = !entry.snapshot.open.has(key);
  const next = new Set(entry.snapshot.open);
  if (opening) next.add(key);
  else next.delete(key);
  update(entry, { open: next });

  if (opening) {
    const snap = entry.snapshot;
    if (kind === "c" && snap.schemas[parts[0]]?.state === "error") {
      ensureSchemas(profile, authEpoch, parts[0], true);
    } else if (kind === "s") {
      const sk = pathKey(parts[0], parts[1]);
      if (snap.tables[sk]?.state === "error") ensureTables(profile, authEpoch, parts[0], parts[1], true);
      if (includeVolumes && snap.volumes[sk]?.state === "error") {
        ensureVolumes(profile, authEpoch, parts[0], parts[1], true);
      }
    } else if (kind === "t" && snap.columns[pathKey(...parts)]?.state === "error") {
      ensureColumns(profile, authEpoch, parts[0], parts[1], parts[2], true);
    } else if ((kind === "v" || kind === "d") && snap.volumeDirs[parts[0]]?.state === "error") {
      ensureVolumeDir(profile, authEpoch, parts[0], true);
    }
    if (kind === "c" && parts[0] !== snap.prefs.current) {
      saveCatalogPrefs(profile, authEpoch, { ...snap.prefs, current: parts[0] }).catch(() => {});
    }
  }
}

export function toggleGroup(profile: string, authEpoch: number, groupKey: string) {
  const entry = getEntry(profile, authEpoch);
  const next = new Set(entry.snapshot.closedGroups);
  if (next.has(groupKey)) next.delete(groupKey);
  else next.add(groupKey);
  update(entry, { closedGroups: next });
}

export function toggleSection(profile: string, authEpoch: number, section: Section) {
  const entry = getEntry(profile, authEpoch);
  update(entry, { sections: { ...entry.snapshot.sections, [section]: !entry.snapshot.sections[section] } });
}

export function collapseAllNodes(profile: string, authEpoch: number) {
  const entry = getEntry(profile, authEpoch);
  update(entry, { open: new Set(), closedGroups: new Set() });
}

export function saveCatalogPrefs(profile: string, authEpoch: number, next: Prefs): Promise<void> {
  const entry = getEntry(profile, authEpoch);
  const prev = entry.snapshot.prefs;
  update(entry, { prefs: next, prefsLoaded: true });
  return SQLService.SaveCatalogPrefs(profile, next).catch((e) => {
    update(entry, { prefs: prev });
    throw e;
  });
}

/** Completion shares the tree's in-flight reads. A sign-in change or reload
 * invalidates the pending lookup even if its request completes much later. */
export function completionCatalog(
  profile: string,
  epoch: number,
  path: string[],
  signal: AbortSignal,
): Promise<CatalogSnapshot | undefined> {
  const entry = getEntry(profile, epoch);
  const version = entry.epoch;
  if (!path.length) ensureCatalogs(profile, epoch);
  else if (path.length === 1) ensureSchemas(profile, epoch, path[0]);
  else if (path.length === 2) ensureTables(profile, epoch, path[0], path[1]);
  else ensureColumns(profile, epoch, path[0], path[1], path[2]);
  return new Promise(resolve => {
    function done() {
      const s = entry.snapshot;
      const valid = !signal.aborted && entry.epoch === version;
      const state = !path.length ? s.all : path.length === 1 ? s.schemas[path[0]] :
        path.length === 2 ? s.tables[pathKey(...path)] : s.columns[pathKey(...path)];
      if (valid && state?.state === "loading") return;
      entry.listeners.delete(done);
      signal.removeEventListener("abort", done);
      resolve(valid && state?.state === "ready" ? s : undefined);
    }
    signal.addEventListener("abort", done);
    entry.listeners.add(done);
    done();
  });
}
