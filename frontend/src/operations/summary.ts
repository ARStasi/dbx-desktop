import { useSyncExternalStore } from "react";
import type { OperationsIdentity } from "../../bindings/dbx-desktop";

type Summary = Readonly<
  OperationsIdentity & {
    selected: number;
    /** Workspaces with all three observed, untruncated metrics. */
    covered: number;
    /** Null when the run report has any missing workspace or is truncated. */
    failed: number | null;
    at: number;
  }
>;

// One active reporting scope per window. No facts or summaries survive a
// change of reporting identity, selected IDs, or reporting warehouse.
let current: Summary | null = null;
const listeners = new Set<() => void>();
function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
export function useOperationsSummary() {
  return useSyncExternalStore(subscribe, () => current);
}
export function publishSummary(next: Summary | null) {
  if (current === next) return;
  current = next;
  listeners.forEach((fn) => fn());
}
