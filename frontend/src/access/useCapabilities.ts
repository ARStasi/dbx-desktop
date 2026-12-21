import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { AccessService, type Capabilities } from "../../bindings/dbx-desktop";
import { errorText } from "../lib";

export interface CapabilityRecord {
  caps: Capabilities | null;
  loading: boolean;
  error: string;
  loadedEpoch: number;
}

export type CapabilityState = {
  caps: Capabilities | null;
  loading: boolean;
  error: string;
  /**
   * Whether to show a feature. Core features stay visible until a check says
   * otherwise; new, access-dependent ones (pass `optIn`) appear only once a
   * check confirms them, so nothing flashes in and out.
   */
  has: (id: string, optIn?: boolean) => boolean;
  recheck: () => void;
  /** Reloads after a report showed missing access, without a full recheck. */
  reload: () => void;
};

const EMPTY_RECORD: CapabilityRecord = {
  caps: null,
  loading: false,
  error: "",
  loadedEpoch: -1,
};

let records: Record<string, CapabilityRecord> = {};
const listeners = new Set<() => void>();
const inFlight = new Map<string, Promise<void>>();

const versions = new Map<string, number>();
const sessions = new Map<string, number>();
export function purgeCapabilities(profile: string) {
  sessions.set(profile, (sessions.get(profile) ?? 0) + 1);
  versions.set(profile, (versions.get(profile) ?? 0) + 1);
  records = { ...records };
  delete records[profile];
  emit();
}

function emit() {
  for (const l of listeners) l();
}

function setRecord(profile: string, patch: Partial<CapabilityRecord>) {
  const cur = records[profile] ?? EMPTY_RECORD;
  records = { ...records, [profile]: { ...cur, ...patch } };
  emit();
}

export function capabilityHas(caps: Capabilities | null | undefined, id: string, optIn = false): boolean {
  if (!caps || caps.authError) return !optIn;
  const f = (caps.features ?? []).find((x) => x.id === id);
  return f ? f.available : !optIn;
}

export async function loadCapabilities(profile: string, authEpoch: number, refresh: boolean): Promise<void> {
  const key = JSON.stringify([profile, refresh, authEpoch, sessions.get(profile)]);
  const existing = inFlight.get(key);
  if (existing) return existing;

  const version = (versions.get(profile) ?? 0) + 1;
  versions.set(profile, version);
  setRecord(profile, { loading: true, loadedEpoch: authEpoch });
  const p = (async () => {
    try {
      const c = await AccessService.Capabilities(profile, refresh);
      if (versions.get(profile) !== version) return;
      setRecord(profile, { caps: c, loading: false, error: "", loadedEpoch: authEpoch });
    } catch (e) {
      if (versions.get(profile) !== version) return;
      setRecord(profile, { loading: false, error: errorText(e), loadedEpoch: authEpoch });
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, p);
  return p;
}

export function ensureCapabilities(profile: string, authEpoch = 0) {
  const rec = records[profile];
  if (rec && (rec.loadedEpoch === authEpoch && (rec.loading || rec.caps !== null))) return;
  loadCapabilities(profile, authEpoch, rec?.loadedEpoch !== authEpoch).catch(() => {});
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function getAllSnapshot(): Record<string, CapabilityRecord> {
  return records;
}

export function getCapabilityRecord(profile: string | undefined): CapabilityRecord {
  return profile ? records[profile] ?? EMPTY_RECORD : EMPTY_RECORD;
}

export function useAllCapabilities(): Record<string, CapabilityRecord> {
  return useSyncExternalStore(subscribe, getAllSnapshot);
}

/** Subscribes only to one workspace's capability record so other workspaces don't trigger re-renders. */
export function useCapabilityRecord(profile: string | undefined): CapabilityRecord {
  return useSyncExternalStore(
    subscribe,
    () => (profile ? records[profile] ?? EMPTY_RECORD : EMPTY_RECORD),
  );
}

/**
 * What the signed-in user can do in a workspace, checked against Databricks.
 * Backed by a shared per-workspace store so switching or viewing workspaces
 * side-by-side keeps each workspace's capabilities loaded simultaneously.
 */
export function useCapabilities(profile: string | undefined, authEpoch: number, user?: string): CapabilityState {
  const rec = useCapabilityRecord(profile);

  useEffect(() => {
    if (!profile) return;
    ensureCapabilities(profile, authEpoch);
  }, [profile, authEpoch, user]);

  const has = useCallback(
    (id: string, optIn = false) => capabilityHas(rec.caps, id, optIn),
    [rec.caps],
  );

  const recheck = useCallback(() => {
    if (profile) loadCapabilities(profile, authEpoch, true).catch(() => {});
  }, [profile, authEpoch]);

  const reload = useCallback(() => {
    if (profile) loadCapabilities(profile, authEpoch, false).catch(() => {});
  }, [profile, authEpoch]);

  return useMemo(
    () => ({ caps: rec.caps, loading: rec.loading, error: rec.error, has, recheck, reload }),
    [rec.caps, rec.loading, rec.error, has, recheck, reload],
  );
}
