import { enabled } from "./features";
import { sameIdentity, type ResourceRef } from "./resource";

// Session-only, no display text from results, statements or logs.
let items: ResourceRef[] = [];
export function remember(ref: ResourceRef) {
  if (!enabled("X1") || !ref.workspaceId || !ref.user || !ref.id) return;
  const { profile, user, workspaceId, kind, id } = ref;
  items = [
    { profile, user, workspaceId, kind, id },
    ...items.filter((x) => !sameIdentity(x, ref) || x.kind !== kind || x.id !== id),
  ].slice(0, 30);
}
export function forgetRecent(profile: string) {
  items = items.filter((x) => x.profile !== profile);
}
export function recentFor(identity: { profile: string; user: string; workspaceId: string; authError?: string }) {
  return items.filter((x) => sameIdentity(x, identity));
}
