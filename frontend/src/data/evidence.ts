import type { GrantReport, Membership, Observation } from "../../bindings/dbx-desktop/internal/discovery/models";

export function explain(report: GrantReport, selected: string, membership: Membership | undefined, privilege: string) {
  const principals = new Set([selected, ...(membership?.groups ?? [])]);
  const path = (name: string) => (name === selected ? name : selected + " → " + name);
  const required = ["USE_CATALOG", "USE_SCHEMA", privilege];
  if (privilege === "USE_CATALOG") required.splice(1);
  else if (privilege === "USE_SCHEMA") required.splice(2);
  return required.map((need, i) => {
    const scope = report.scopes?.[i];
    const matches: string[] = [];
    if (scope?.owner && principals.has(scope.owner)) matches.push(path(scope.owner) + " · owner");
    for (const g of scope?.grants ?? []) {
      if (g.principal && principals.has(g.principal) && [need, "ALL_PRIVILEGES"].includes(g.privilege))
        matches.push(
          path(g.principal) +
            " · " +
            g.privilege +
            (g.inheritedFrom ? " inherited from " + g.inheritedFrom : " directly granted"),
        );
    }
    const unresolved = scope?.grants?.some((g) => !g.principal);
    const verified = scope?.complete && scope.authoritative && scope.owner && membership?.complete && !unresolved;
    return {
      need,
      scope,
      matches,
      status: matches.length ? "Supported path" : verified ? "Missing prerequisite" : "Incomplete evidence",
    };
  });
}

export function reviewFindings(
  report: GrantReport | undefined,
  tags: string[] | undefined,
  required: string[],
  browseOnly: boolean,
) {
  const queue = new Set<string>();
  const visibleKeys = new Set(tags?.map((t) => t.split(" = ")[0]));
  if (!browseOnly && tags)
    for (const key of required.map((t) => t.trim()).filter(Boolean)) {
      if (!visibleKeys.has(key)) queue.add("Required tag absent · " + key);
    }
  for (const scope of report?.scopes ?? []) {
    if (!browseOnly && !scope.owner && scope.kind === "table" && scope.complete)
      queue.add("Missing owner metadata · " + scope.name);
    if (scope.grants?.some((g) => !g.principal)) queue.add("Unresolved principal · " + scope.name);
  }
  return [...queue];
}

// Keep the most recent observation of a directed relationship. Each source
// workspace, period and metastore owns an independent graph.
export function mergeEdges(rows: Observation[]) {
  const byKey = new Map<string, Observation>();
  for (const row of rows) {
    const key = JSON.stringify([row.source, row.target, row.entity, row.entityId, row.runId]);
    if (!byKey.has(key) || byKey.get(key)!.observedAt < row.observedAt) byKey.set(key, row);
  }
  return Array.from(byKey.values()).sort((a, b) => b.observedAt - a.observedAt);
}
export function neighbors(rows: Observation[], root: string, expanded: string[]) {
  const seen = new Set(expanded);
  const names = new Set<string>();
  for (const r of rows) for (const n of [r.source, r.target]) if (n && n !== root && !seen.has(n)) names.add(n);
  return Array.from(names).sort();
}
export function impact(rows: Observation[], root: string) {
  const seen = new Set([root]);
  const remaining = [root];
  const edges: Observation[] = [];
  while (remaining.length) {
    const source = remaining.shift()!;
    for (const row of rows) {
      if (row.source !== source) continue;
      edges.push(row);
      if (row.target && !seen.has(row.target)) {
        seen.add(row.target);
        remaining.push(row.target);
      }
    }
  }
  return edges;
}
export function latestProducer(rows: Observation[], root: string) {
  return mergeEdges(rows).find((r) => r.entity === "JOB" && r.state === "SUCCESS" && r.target === root && !!r.runId);
}

// One billing result per confirmed job. Never multiply usage by the number
// of relationships or outputs in the displayed graph.
export function jobUsage(rows: Observation[], costs: Record<string, { dbus: string }>) {
  const jobs = [...new Set(rows.filter((r) => r.entity === "JOB" && r.entityId && r.runId).map((r) => r.entityId))];
  const billed = jobs.filter((j) => !!costs[j]?.dbus && Number.isFinite(Number(costs[j].dbus)));
  const sum = billed.reduce((total, j) => total + Number(costs[j].dbus), 0);
  return { jobs, billed, sum };
}
