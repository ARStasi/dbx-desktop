import { useEffect, useState } from "react";
import {
  ProjectService,
  WorkspaceService,
  type Capabilities,
  type ProjectSummary,
  type Workspace,
} from "../../bindings/dbx-desktop";
import { capabilityHas } from "../access/useCapabilities";
import { isViewVisible } from "../workspaces/model";
import { recentFor } from "./recent";
import type { ResourceRef } from "./resource";

type Links = { resources: ResourceRef[]; projects: ProjectSummary[] };
const empty: Links = { resources: [], projects: [] };

// A recent reference is a hint. Don't display its name or ID until a fresh
// scoped read succeeds. Keep these checks bounded and cancel on dismissal.
export function useQuickLinks(ws?: Workspace, caps?: Capabilities | null) {
  const [current, setCurrent] = useState<{ ws: Workspace; caps: Capabilities; links: Links }>();
  useEffect(() => {
    setCurrent(undefined);
    if (!ws || ws.meta.hidden || !caps?.user || caps.authError || !caps.workspaceId || caps.profile !== ws.profile.name)
      return;
    const id = { profile: caps.profile, user: caps.user, workspaceId: caps.workspaceId };
    let active = true;
    let links = empty;
    const publish = (patch: Partial<Links>) => {
      links = { ...links, ...patch };
      if (active) setCurrent({ ws, caps, links });
    };
    const calls = new Set<{ cancel: () => unknown }>();
    const projects = ProjectService.ListProjects();
    calls.add(projects);
    projects
      .then((list) =>
        publish({
          projects: (list ?? [])
            .filter((p) => p.exists && p.stageProfiles?.[p.activeStage] === id.profile)
            .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
            .slice(0, 4),
        }),
      )
      .catch(() => {});
    const items = recentFor(caps)
      .filter((r) => isViewVisible(ws, r.kind === "table" ? "data" : "jobs", (key) => capabilityHas(caps, key, true)))
      .slice(0, 6);
    async function worker() {
      while (active && items.length) {
        const ref = items.shift()!;
        const [catalog, schema, table, ...rest] = ref.id.split(".");
        if (ref.kind === "table" && (!table || rest.length)) continue;
        const call =
          ref.kind === "table"
            ? WorkspaceService.DiscoveryTable(id, { catalog, schema, table })
            : WorkspaceService.InspectJob(id, ref.id, ref.kind === "pipeline");
        calls.add(call);
        try {
          await call;
          publish({ resources: [...links.resources, ref] });
        } catch {
          /* No suggestion for an unavailable object. */
        } finally {
          calls.delete(call);
        }
      }
    }
    void worker();
    void worker();
    return () => {
      active = false;
      calls.forEach((call) => void call.cancel());
    };
  }, [ws, caps]);
  return current && ws === current.ws && caps === current.caps ? current.links : empty;
}
