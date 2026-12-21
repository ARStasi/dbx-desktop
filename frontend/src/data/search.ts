import type { Location, Page, Table } from "../../bindings/dbx-desktop/internal/discovery/models";

export const root: Location = { catalog: "", schema: "", table: "" };
export const fullName = (l: Location) => [l.catalog, l.schema, l.table].filter(Boolean).join(".");
export const quotedName = (l: Location) =>
  [l.catalog, l.schema, l.table].map((part) => "`" + part.replace(/`/g, "``") + "`").join(".");
export const starter = (l: Location, cap = 0) =>
  "SELECT * FROM " + quotedName(l) + "\nLIMIT " + (cap > 0 ? Math.min(100, cap) : 100);

export type Filters = { term: string; catalogs: string[]; schema: string; kind: string; owner: string; tags: boolean };
export type Hit = {
  location: Location;
  kind: string;
  owner: string;
  rank: number;
  reason: string;
  column?: string;
};

export function match(t: Table, term: string, tags: string[] = []): Hit | undefined {
  const query = term.trim().toLowerCase();
  const { location, kind, owner } = t;
  if (!query) return { location, kind, owner, rank: 0, reason: "In scope" };
  let best: Hit | undefined;
  function consider(name: string, reason: string, description = false, column?: string) {
    const text = name.toLowerCase();
    if (!text.includes(query)) return;
    const rank = description ? 3 : text === query ? 0 : text.startsWith(query) ? 1 : 2;
    if (!best || rank < best.rank) best = { location, kind, owner, rank, reason, column };
  }
  consider(location.table, "Name");
  consider(fullName(location), "Qualified name");
  for (const col of t.columns ?? []) consider(col.name, "Column · " + col.name, false, col.name);
  consider(t.comment, "Description", true);
  for (const col of t.columns ?? []) consider(col.comment, "Comment · " + col.name, true, col.name);
  for (const tag of tags) consider(tag, "Tag · " + tag, true);
  return best;
}

const hitCollator = new Intl.Collator();

export function rankHits(hits: Iterable<Hit>) {
  return Array.from(hits).sort((a, b) => a.rank - b.rank || hitCollator.compare(fullName(a.location), fullName(b.location)));
}

type Task = { scope: Location; token: string; table?: Table };
export type Failure = { task: Task; error: string };
export interface Progress {
  hits: Hit[];
  pending: number;
  pages: number;
  tables: number;
  missingColumns: number;
  failures: Failure[];
  fetchedAt: number;
  paused: boolean;
}
export type ReadPage = (scope: Location, token: string) => Promise<Page> & { cancel?: () => unknown };

/** Each search owns a bounded work queue. A disposed queue can neither
 * publish a late page nor schedule any of its children. */
export function searchMetadata(filters: Filters, read: ReadPage, publish: (progress: Progress) => void) {
  const hits = new Map<string, Hit>();
  const queue: Task[] = filters.catalogs.map((catalog) => ({ scope: { ...root, catalog }, token: "" }));
  const active = new Set<ReturnType<ReadPage>>();
  const failures: Failure[] = [];
  let disposed = false,
    pages = 0,
    tables = 0,
    missingColumns = 0,
    fetchedAt = 0;
  let remaining = 250;
  const owner = filters.owner.trim().toLowerCase();
  const schema = filters.schema.trim().toLowerCase();
  function collect({ scope, table, token }: Task, page: Page) {
    fetchedAt = Math.max(page.fetchedAt, fetchedAt);
    pages++;
    if (page.next && page.next !== token) queue.unshift({ scope, table, token: page.next });
    if (table) {
      const found = match(table, filters.term, page.names ?? []);
      if (found) hits.set(fullName(scope), found);
      return;
    }
    if (!scope.schema) {
      for (const name of page.names ?? []) {
        if (name.toLowerCase().includes(schema)) queue.push({ scope: { ...scope, schema: name }, token: "" });
      }
      return;
    }
    for (const item of page.tables ?? []) {
      tables++;
      if (!item.owner.toLowerCase().includes(owner)) continue;
      if (filters.kind && filters.kind !== (item.kind.includes("VIEW") ? "view" : "table")) continue;
      if (!item.columns?.length) missingColumns++;
      const hit = match(item, filters.term);
      if (hit) hits.set(fullName(item.location), hit);
      else if (filters.tags) queue.push({ scope: item.location, token: "", table: item });
    }
  }
  let publishTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPublishAt = 0;

  function emitNow() {
    if (publishTimer !== null) {
      clearTimeout(publishTimer);
      publishTimer = null;
    }
    if (disposed) return;
    lastPublishAt = Date.now();
    publish({
      hits: rankHits(hits.values()),
      pending: queue.length + active.size,
      pages,
      tables,
      missingColumns,
      failures: [...failures],
      fetchedAt,
      paused: !active.size && queue.length > 0,
    });
  }

  function schedulePublish() {
    const doneOrPaused = active.size === 0;
    const elapsed = Date.now() - lastPublishAt;
    if (doneOrPaused || elapsed >= 80) {
      emitNow();
    } else if (publishTimer === null) {
      publishTimer = setTimeout(emitNow, 80 - elapsed);
    }
  }

  function pump() {
    if (disposed) return;
    while (active.size < 3 && queue.length && remaining > 0) {
      const task = queue.shift()!;
      remaining--;
      const call = read(task.scope, task.token);
      active.add(call);
      call
        .then(
          (page) => {
            if (!disposed) collect(task, page);
          },
          (e) => {
            if (!disposed) failures.push({ task, error: e instanceof Error ? e.message : String(e) });
          },
        )
        .finally(() => {
          active.delete(call);
          pump();
        });
    }
    schedulePublish();
  }
  pump();
  return {
    cancel() {
      disposed = true;
      if (publishTimer !== null) {
        clearTimeout(publishTimer);
        publishTimer = null;
      }
      for (const call of active) call.cancel?.();
      queue.length = 0;
    },
    more() {
      remaining += 250;
      pump();
    },
    retry(failure: Failure) {
      const index = failures.indexOf(failure);
      if (index < 0) return;
      failures.splice(index, 1);
      queue.unshift(failure.task);
      remaining = Math.max(remaining, 1);
      pump();
    },
  };
}
