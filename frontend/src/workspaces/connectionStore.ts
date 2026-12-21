import { useSyncExternalStore } from "react";
import { WorkspaceService } from "../../bindings/dbx-desktop";
import { purgeCapabilities } from "../access/useCapabilities";
import { forgetRecent } from "../shared/recent";
import { purgeCatalogs } from "../sql/catalogStore";
import { errorText } from "../lib";
import type { WorkspaceConnection } from "./model";

const EMPTY_CONN: WorkspaceConnection = {
  status: "disconnected",
  user: "",
  error: "",
  checkedAt: 0,
};

let snapshot: Record<string, WorkspaceConnection> = {};
const listeners = new Set<() => void>();
const inFlight = new Map<string, Promise<WorkspaceConnection>>();

function emit() {
  for (const l of listeners) l();
}

function setConn(profile: string, next: WorkspaceConnection) {
  const old = snapshot[profile];
  if (old?.user && next.user !== old.user) {
    purgeCapabilities(profile);
    purgeCatalogs(profile);
    forgetRecent(profile);
  }
  snapshot = { ...snapshot, [profile]: next };
  emit();
}

export function getConnection(profile: string): WorkspaceConnection {
  return snapshot[profile] ?? EMPTY_CONN;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function getAllSnapshot(): Record<string, WorkspaceConnection> {
  return snapshot;
}

export function useConnections(): Record<string, WorkspaceConnection> {
  return useSyncExternalStore(subscribe, getAllSnapshot);
}

export function useWorkspaceConnection(profile: string | undefined): WorkspaceConnection {
  return useSyncExternalStore(
    subscribe,
    () => (profile ? snapshot[profile] ?? EMPTY_CONN : EMPTY_CONN),
  );
}

/** Independently establishes or refreshes a connection for one workspace. */
export async function connectWorkspace(profile: string, force = false): Promise<WorkspaceConnection> {
  const existing = inFlight.get(profile);
  if (existing) return existing;
  if (!force) {
    if (snapshot[profile]?.status === "connected") return snapshot[profile];
  }

  const prev = snapshot[profile] ?? EMPTY_CONN;
  if (prev.status !== "connected") setConn(profile, { ...prev, status: "connecting", error: "" });

  let p!: Promise<WorkspaceConnection>;
  p = (async () => {
    try {
      const info = await WorkspaceService.Connect(profile);
      const next: WorkspaceConnection = {
        status: info.status === "connected" ? "connected" : info.status === "expired" ? "expired" : "error",
        user: info.user ?? "",
        error: info.error ?? "",
        checkedAt: info.checkedAt || Date.now(),
      };
      if (inFlight.get(profile) !== p) return getConnection(profile);
      setConn(profile, next);
      return next;
    } catch (e) {
      const next: WorkspaceConnection = {
        status: "error",
        user: "",
        error: errorText(e),
        checkedAt: Date.now(),
      };
      if (inFlight.get(profile) !== p) return getConnection(profile);
      setConn(profile, next);
      return next;
    } finally {
      if (inFlight.get(profile) === p) inFlight.delete(profile);
    }
  })();

  inFlight.set(profile, p);
  return p;
}

/** Disconnects one workspace cleanly without disturbing other workspaces. */
export async function disconnectWorkspace(profile: string): Promise<void> {
  inFlight.delete(profile);
  setConn(profile, { ...EMPTY_CONN, checkedAt: Date.now() });
  try {
    await WorkspaceService.Disconnect(profile);
  } catch {
    // Ignore errors when disconnecting locally.
  }

}

/** Records a live user identity discovered by Overview or another call. */
export function markConnected(profile: string, user: string) {
  const cur = snapshot[profile];
  if (cur?.status === "connected" && cur.user !== user) {
    markConnectionError(profile, "Identity changed. Reconnect to continue.");
  }
}

/** Records an auth error discovered by Overview or another call. */
export function markConnectionError(profile: string, error: string, expired = false) {
  setConn(profile, {
    status: expired ? "expired" : "error",
    user: "",
    error,
    checkedAt: Date.now(),
  });
}

/** Connects multiple workspaces concurrently. */
export async function connectMany(profiles: string[], force = false): Promise<void> {
  await Promise.all(profiles.map((p) => connectWorkspace(p, force)));
}
