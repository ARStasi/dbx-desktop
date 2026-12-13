import { InsightsService, type OperationsIdentity } from "../../bindings/dbx-desktop";
import type { Scope } from "./useReport";
import { sharedRequest } from "./sharedRequest";

type Request = ReturnType<typeof InsightsService.RunOperations>;
const share = sharedRequest<Awaited<Request>>();

// Scheduled and interactive reports can overlap. Only coalesce requests
// with exactly the same principal, warehouse, inputs and workspace IDs.
export function runReport(who: OperationsIdentity, warehouse: string, metric: string, scope: Scope) {
  const { profile, user, workspaceId } = who;
  const { from, until, tag } = scope;
  const ids = [...new Set(scope.ids)].sort();
  const key = JSON.stringify([profile, user, workspaceId, warehouse, metric, ids, from, until, tag ?? ""]);
  return share(key, () =>
    InsightsService.RunOperations({ profile, user, workspaceId }, warehouse, metric, { from, until, tag, ids }, true),
  );
}
