import { useSyncExternalStore } from "react";
import { CloudStatusService } from "../../bindings/dbx-desktop";
import type { Provider } from "../../bindings/dbx-desktop/internal/cloudstatus/models";
import { errorText } from "../lib";
import type { Watch } from "./health";

export interface CloudStatusState {
  providers: Provider[];
  watch: Watch;
  ready: boolean;
  error: string;
  watchError: string;
  loading: boolean;
  saving: boolean;
  now: number;
  refresh: (force?: boolean) => Promise<void>;
  loadWatch: () => Promise<void>;
  save: (providerID: string, ids: string[]) => Promise<void>;
}

const FOCUS_COOLDOWN_MS = 15_000;
const POLL_INTERVAL_MS = 60_000;

let inflight = false;
let saveInFlight = false;
let lastFetchAt = 0;
let initialized = false;
let pollTimer: number | null = null;
let onFocusHandler: (() => void) | null = null;

const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

let state: CloudStatusState;

function setState(patch: Partial<CloudStatusState>) {
  state = { ...state, ...patch };
  emit();
}

async function refresh(force = false): Promise<void> {
  if (inflight) return;
  if (!force && lastFetchAt > 0 && Date.now() - lastFetchAt < FOCUS_COOLDOWN_MS) return;
  inflight = true;
  if (!state.loading) setState({ loading: true });
  try {
    const providers = (await CloudStatusService.Snapshot(force)) ?? [];
    lastFetchAt = Date.now();
    setState({ providers, error: "", loading: false, now: lastFetchAt });
  } catch (e) {
    setState({ error: errorText(e), loading: false, now: Date.now() });
  } finally {
    inflight = false;
  }
}

async function loadWatch(): Promise<void> {
  try {
    const value = (await CloudStatusService.Watch()) ?? {};
    const watch = Object.fromEntries(Object.entries(value).map(([id, regions]) => [id, regions ?? []]));
    setState({ watch, ready: true, watchError: "" });
  } catch (e) {
    setState({ watchError: errorText(e) });
  }
}

async function save(providerID: string, ids: string[]): Promise<void> {
  if (!state.ready || saveInFlight) return;
  saveInFlight = true;
  setState({ saving: true });
  try {
    const next = { ...state.watch, [providerID]: ids };
    await CloudStatusService.SaveWatch(next);
    setState({ watch: next, watchError: "", saving: false });
  } catch (e) {
    setState({ watchError: errorText(e), saving: false });
  } finally {
    saveInFlight = false;
  }
}

state = {
  providers: [],
  watch: {},
  ready: false,
  error: "",
  watchError: "",
  loading: false,
  saving: false,
  now: Date.now(),
  refresh,
  loadWatch,
  save,
};

function startPolling() {
  if (!initialized) {
    initialized = true;
    void refresh(false);
    void loadWatch();
  }
  if (pollTimer === null) {
    pollTimer = window.setInterval(() => {
      void refresh(false);
    }, POLL_INTERVAL_MS);
  }
  if (onFocusHandler === null) {
    onFocusHandler = () => {
      if (Date.now() - lastFetchAt >= FOCUS_COOLDOWN_MS) {
        void refresh(false);
      }
    };
    window.addEventListener("focus", onFocusHandler);
  }
}

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (onFocusHandler !== null) {
    window.removeEventListener("focus", onFocusHandler);
    onFocusHandler = null;
  }
}

function subscribe(cb: () => void) {
  const wasEmpty = listeners.size === 0;
  listeners.add(cb);
  if (wasEmpty) startPolling();
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) stopPolling();
  };
}

function getSnapshot(): CloudStatusState {
  return state;
}

export function useCloudStatus(): CloudStatusState {
  return useSyncExternalStore(subscribe, getSnapshot);
}
