import { useEffect, useMemo, useRef, useState } from "react";
import { WorkspaceService, type Workspace } from "../../bindings/dbx-desktop";
import type { Identity, Location, Table } from "../../bindings/dbx-desktop/internal/discovery/models";
import { capabilityHas, useAllCapabilities } from "../access/useCapabilities";
import { displayName, errorText, openExternal } from "../lib";
import { sameIdentity, type ResourceRef } from "../shared/resource";
import { effectiveSecurity, isViewVisible } from "../workspaces/model";
import { enabled } from "../shared/features";
import { remember } from "../shared/recent";
import { EvidencePanel } from "./EvidencePanel";
import { ImportWizard } from "./ImportWizard";
import { AnalysisPanel } from "./AnalysisPanel";
import { fullName, quotedName, root, searchMetadata, starter, type Filters, type Progress } from "./search";
import "./data.css";

function useNames(id: Identity, scope: Location) {
  const [names, setNames] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    let disposed = false;
    let call: ReturnType<typeof WorkspaceService.DiscoveryPage> | undefined;
    async function load() {
      setNames([]);
      setLoading(true);
      setError("");
      const all = new Set<string>();
      let token = "";
      try {
        do {
          call = WorkspaceService.DiscoveryPage(id, scope, token);
          const page = await call;
          if (disposed) return;
          for (const name of page.names ?? []) all.add(name);
          setNames(Array.from(all).sort());
          token = page.next;
        } while (token);
      } catch (e) {
        if (!disposed) setError(errorText(e));
      } finally {
        if (!disposed) setLoading(false);
      }
    }
    load();
    return () => {
      disposed = true;
      call?.cancel();
    };
  }, [id, scope, epoch]);
  return { names, error, loading, reload: () => setEpoch((n) => n + 1) };
}

interface Props {
  workspace: Workspace;
  visible: boolean;
  onOpenInSQL: (sql: string) => void;
  onOpenRun?: (id: string) => void;
  search?: string;
  searchId?: string;
  target?: ResourceRef;
  importPath?: string;
  importId?: string;
}

function readFavorites(key: string): Location[] {
  try {
    const names: unknown = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(names)
      ? names.filter((l) => l && ["catalog", "schema", "table"].every((k) => typeof l[k] === "string"))
      : [];
  } catch {
    return [];
  }
}

type Selection = { scope: Location; column?: string };

export function DataExplorer(props: Props) {
  const profile = props.workspace.profile.name;
  const caps = useAllCapabilities()[profile]?.caps;
  const identity = useMemo(
    () => ({ profile, user: caps?.user ?? "", workspaceId: caps?.workspaceId ?? "" }),
    [profile, caps?.user, caps?.workspaceId],
  );
  if (!caps || caps.authError || !identity.user) return <p role="status">Checking workspace access…</p>;
  // Remount when the user narrows visibility, even within one sign-in.
  return (
    <Explorer
      key={JSON.stringify([identity, props.workspace.meta.visibility, caps.checkedAt])}
      {...props}
      id={identity}
      canSQL={isViewVisible(props.workspace, "sql", (feature) => capabilityHas(caps, feature))}
    />
  );
}

type ExplorerProps = Props & { id: Identity; canSQL: boolean };
const initial = { term: "", catalogs: [] as string[], schema: "", kind: "", owner: "", tags: false };

function Explorer(props: ExplorerProps) {
  const { id, workspace: ws, visible, search, searchId, target } = props;
  const catalogs = useNames(id, root);
  const [wizard, setWizard] = useState<{ path: string; key: string }>();
  const canImport =
    enabled("A4") &&
    !!id.workspaceId &&
    props.canSQL &&
    !effectiveSecurity(ws.meta).readOnly &&
    !ws.meta.visibility?.hiddenViews?.includes("volumes");
  useEffect(() => {
    if (canImport && props.importId && props.importPath) {
      setSelection(undefined);
      setWizard({ key: props.importId, path: props.importPath });
    }
  }, [props.importId, props.importPath, canImport]);
  const favoriteKey = "dbx.tables." + JSON.stringify([id.profile, id.user, id.workspaceId || ws.profile.host]);
  const [favorites, setFavorites] = useState(() => readFavorites(favoriteKey));
  const [selection, setSelection] = useState<Selection>();
  const [filters, setFilters] = useState<Filters>(initial);
  const [applied, setApplied] = useState<Filters>();
  const [progress, setProgress] = useState<Progress>();
  const [cancelled, setCancelled] = useState(false);
  const [limit, setLimit] = useState(50);
  const queue = useRef<ReturnType<typeof searchMetadata>>();
  const handled = useRef<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef<{ element: HTMLElement; top: number }>();
  function open(item: Selection) {
    const element = document.activeElement as HTMLElement;
    previous.current = { element, top: element.closest(".content")?.scrollTop ?? 0 };
    setSelection(item);
  }
  function back() {
    setSelection(undefined);
    requestAnimationFrame(() => {
      const prev = previous.current;
      const content = heading.current?.closest(".content");
      if (content) content.scrollTop = prev?.top ?? 0;
      (prev?.element.isConnected ? prev.element : heading.current)?.focus({ preventScroll: true });
    });
  }
  function cancel() {
    queue.current?.cancel();
    queue.current = undefined;
    setCancelled(true);
  }
  function reset() {
    cancel();
    setProgress(undefined);
    setApplied(undefined);
  }
  function start(next: Filters) {
    reset();
    setCancelled(false);
    setSelection(undefined);
    setWizard(undefined);
    setLimit(50);
    setFilters(next);
    const scope = { ...next, catalogs: next.catalogs.length ? next.catalogs : catalogs.names };
    setApplied(scope);
    queue.current = searchMetadata(scope, (l, token) => WorkspaceService.DiscoveryPage(id, l, token), setProgress);
  }
  useEffect(() => () => queue.current?.cancel(), []);
  useEffect(() => {
    if (!visible && progress?.pending && !progress.paused) cancel();
  }, [visible, progress]);
  useEffect(() => {
    if (visible && searchId && searchId !== handled.current && !catalogs.loading && catalogs.names.length) {
      handled.current = searchId;
      start({ ...initial, term: search ?? "" });
    }
  }, [searchId, search, catalogs.loading, catalogs.names, visible]);
  useEffect(() => {
    if (target?.kind !== "table" || !sameIdentity(target, id)) return;
    const parts = target.id.split(".");
    if (parts.length === 3) open({ scope: { catalog: parts[0], schema: parts[1], table: parts[2] } });
  }, [target, id]);
  function toggleFavorite(scope: Location) {
    const name = fullName(scope);
    const next = favorites.some((f) => fullName(f) === name)
      ? favorites.filter((f) => fullName(f) !== name)
      : [...favorites, scope];
    localStorage.setItem(favoriteKey, JSON.stringify(next));
    setFavorites(next);
  }
  const patch = (p: Partial<Filters>) => {
    reset();
    setFilters((f) => ({ ...f, ...p }));
  };
  const pinned = favorites.filter((f) => catalogs.names.includes(f.catalog));
  const partial = !!(progress?.pending || progress?.failures.length || progress?.missingColumns || catalogs.error);
  return (
    <>
      {wizard && canImport && (
        <ImportWizard
          key={wizard.key}
          id={id}
          workspace={ws}
          path={wizard.path}
          close={() => setWizard(undefined)}
          open={(scope) => {
            setWizard(undefined);
            open({ scope });
          }}
        />
      )}
      <div hidden={!!selection || (!!wizard && canImport)} className="page data-page">
        <div className="page-head">
          <div>
            <h1 ref={heading} tabIndex={-1}>
              Data Explorer
            </h1>
            <p className="muted">Unity Catalog · {displayName(ws)} · Metadata only</p>
          </div>
          <div className="row">
            {canImport && (
              <button className="btn small" onClick={() => setWizard({ key: crypto.randomUUID(), path: "" })}>
                Import file…
              </button>
            )}
            <button
              className="btn small"
              disabled={catalogs.loading}
              onClick={() => {
                reset();
                setFilters(initial);
                catalogs.reload();
              }}
            >
              Refresh catalogs
            </button>
          </div>
        </div>
        <form
          className="data-form"
          onSubmit={(event) => {
            event.preventDefault();
            start(filters);
          }}
        >
          <div className="row">
            <input
              className="input"
              type="search"
              value={filters.term}
              aria-label="Search all visible metadata"
              placeholder="Find a table, view, column or description"
              onChange={(e) => patch({ term: e.target.value })}
            />
            <button className="btn primary" disabled={catalogs.loading || !catalogs.names.length}>
              Search
            </button>
            {!!progress?.pending && !cancelled && (
              <button className="btn" type="button" onClick={cancel}>
                Cancel
              </button>
            )}
          </div>
          <div className="data-filters">
            <details>
              <summary>
                {filters.catalogs.length ? filters.catalogs.length + " selected" : "All visible"} ·{" "}
                {catalogs.names.length} catalogs
              </summary>
              <div className="card data-catalogs">
                <button className="link" type="button" onClick={() => patch({ catalogs: [] })}>
                  All visible
                </button>
                {catalogs.names.map((c) => (
                  <label key={c}>
                    <input
                      type="checkbox"
                      checked={filters.catalogs.includes(c)}
                      onChange={(e) =>
                        patch({
                          catalogs: e.target.checked
                            ? [...filters.catalogs, c]
                            : filters.catalogs.filter((x) => x !== c),
                        })
                      }
                    />{" "}
                    {c}
                  </label>
                ))}
              </div>
            </details>
            <input
              className="input small"
              aria-label="Schema contains"
              placeholder="Schema"
              value={filters.schema}
              onChange={(e) => patch({ schema: e.target.value })}
            />
            <select
              className="input small"
              aria-label="Object type"
              value={filters.kind}
              onChange={(e) => patch({ kind: e.target.value })}
            >
              <option value="">Tables &amp; views</option>
              <option value="table">Tables</option>
              <option value="view">Views</option>
            </select>
            <input
              className="input small"
              aria-label="Owner contains"
              placeholder="Owner"
              value={filters.owner}
              onChange={(e) => patch({ owner: e.target.value })}
            />
            <label title="Adds a metadata request for each unmatched table">
              <input type="checkbox" checked={filters.tags} onChange={(e) => patch({ tags: e.target.checked })} />{" "}
              Include tags
            </label>
          </div>
        </form>
        {catalogs.loading && <p role="status">Loading visible catalogs…</p>}
        {catalogs.error && (
          <p className="inline-error">
            Partial catalog list · {catalogs.error}{" "}
            <button
              className="link"
              onClick={() => {
                reset();
                setFilters(initial);
                catalogs.reload();
              }}
            >
              Retry
            </button>
          </p>
        )}
        {!catalogs.loading && !catalogs.error && !catalogs.names.length && (
          <p>No visible catalogs. Check your catalog selection and workspace access.</p>
        )}
        {!applied && !!pinned.length && (
          <section className="card">
            <div className="card-head">
              <h2>Favorite tables and views</h2>
            </div>
            <ul className="list">
              {pinned.map((f) => (
                <li key={fullName(f)}>
                  <button className="link mono" onClick={() => open({ scope: f })}>
                    {fullName(f)}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {!applied && !!catalogs.names.length && (
          <p className="muted">
            Search includes unopened schemas. Narrow the scope for faster results. Tag search makes additional requests
            for unmatched tables.
          </p>
        )}
        {progress && applied && (
          <>
            <div className="row" role="status">
              <strong>{progress.hits.length.toLocaleString()} matches</strong>
              {partial && (
                <span className="badge warn">
                  {cancelled ? "Cancelled · partial" : progress.paused ? "Paused · partial" : "Partial"}
                </span>
              )}
              <span className="muted">
                {progress.tables.toLocaleString()} objects checked · {progress.pages} pages · {progress.pending}{" "}
                requests pending
                {progress.fetchedAt > 0 && " · " + new Date(progress.fetchedAt).toLocaleTimeString()}
              </span>
              {progress.paused && !cancelled && (
                <button className="btn small" onClick={() => queue.current?.more()}>
                  Continue search
                </button>
              )}
              {cancelled && (
                <button className="btn small" onClick={() => start(filters)}>
                  Search again
                </button>
              )}
            </div>
            {!!progress.missingColumns && (
              <p className="muted">Column metadata unavailable for {progress.missingColumns} objects.</p>
            )}
            {!!progress.failures.length && (
              <details className="data-errors">
                <summary>{progress.failures.length} requests failed</summary>
                {progress.failures.map((failure, i) => (
                  <div key={i}>
                    {fullName(failure.task.scope)} {failure.task.table ? "tags" : ""} · {failure.error}{" "}
                    {!cancelled && (
                      <button className="link" onClick={() => queue.current?.retry(failure)}>
                        Retry
                      </button>
                    )}
                  </div>
                ))}
              </details>
            )}
            <section className="card">
              {progress.hits.slice(0, limit).map((hit) => (
                <button
                  className="data-result"
                  key={fullName(hit.location)}
                  onClick={() => open({ scope: hit.location, column: hit.column })}
                >
                  <span>
                    <strong className="mono">{fullName(hit.location)}</strong>
                    <small>
                      {hit.kind} · {hit.owner || "Owner unavailable"}
                    </small>
                  </span>
                  <span>{hit.reason}</span>
                </button>
              ))}
              {progress.hits.length > limit && (
                <div className="card-body">
                  <button className="link" onClick={() => setLimit((n) => n + 50)}>
                    Show 50 more
                  </button>
                </div>
              )}
              {!progress.hits.length && (
                <div className="card-body muted">
                  {partial ? "No matches in the metadata checked so far." : "No matches in the selected scope."}
                </div>
              )}
            </section>
          </>
        )}
      </div>
      {selection && (
        <ObjectPage
          {...props}
          key={fullName(selection.scope)}
          selected={selection}
          back={back}
          favorite={favorites.some((f) => fullName(f) === fullName(selection.scope))}
          toggle={() => toggleFavorite(selection.scope)}
        />
      )}
    </>
  );
}

function ObjectPage(
  props: ExplorerProps & { selected: Selection; back: () => void; favorite: boolean; toggle: () => void },
) {
  const {
    selected: { scope, column },
    id,
    workspace: ws,
    canSQL,
    onOpenInSQL,
  } = props;
  const [table, setTable] = useState<Table>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [epoch, setEpoch] = useState(0);
  const [fetched, setFetched] = useState(0);
  const tags = useNames(id, scope);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    back.current?.focus();
    back.current?.closest(".content")?.scrollTo(0, 0);
    let disposed = false;
    setTable(undefined);
    setError("");
    const call = WorkspaceService.DiscoveryTable(id, scope);
    call.then(
      (t) => {
        if (!disposed) {
          setTable(t);
          setFetched(Date.now());
          remember({ ...id, kind: "table", id: fullName(scope) });
        }
      },
      (e) => {
        if (!disposed) setError(errorText(e));
      },
    );
    return () => {
      disposed = true;
      call.cancel();
    };
  }, [id, scope, epoch]);
  const url =
    ws.profile.host.replace(/\/$/, "") +
    "/explore/data/" +
    [scope.catalog, scope.schema, scope.table].map(encodeURIComponent).join("/");
  return (
    <div className="page data-page">
      <div className="row">
        <button className="link" ref={back} onClick={props.back}>
          ← Back to search
        </button>
        <span className="muted">
          Unity Catalog · {displayName(ws)} {table && "· Checked " + new Date(fetched).toLocaleTimeString()}
        </span>
      </div>
      <div className="page-head">
        <h1 className="mono">{fullName(scope)}</h1>
        <button className="btn small" aria-pressed={props.favorite} onClick={props.toggle}>
          {props.favorite ? "★ Favorited" : "☆ Favorite"}
        </button>
      </div>
      {error && (
        <p role="alert">
          {error}{" "}
          <button className="link" onClick={() => setEpoch((n) => n + 1)}>
            Retry
          </button>
        </p>
      )}
      {!error && !table && <p role="status">Loading dataset…</p>}
      {table && (
        <>
          <div className="row">
            {canSQL && (
              <button className="btn primary" onClick={() => onOpenInSQL(starter(scope, ws.meta.execution?.rowLimit))}>
                Open in SQL
              </button>
            )}
            <button
              className="btn"
              onClick={() =>
                navigator.clipboard.writeText(quotedName(scope)).then(
                  () => setCopied("Copied"),
                  () => setCopied("Copy unavailable"),
                )
              }
            >
              {copied || "Copy qualified name"}
            </button>
            <button className="btn" onClick={() => openExternal(url)}>
              Open in Databricks ↗
            </button>
          </div>
          <section className="card">
            <div className="card-head">
              <h2>
                {table.kind} · {table.owner || "Owner unavailable"}
              </h2>
              <button
                className="link"
                onClick={() => {
                  tags.reload();
                  setEpoch((n) => n + 1);
                }}
              >
                Refresh
              </button>
            </div>
            <div className="card-body data-summary">
              <p>{table.comment || "No description available"}</p>
              <div className="row">
                Tags{" "}
                {tags.loading
                  ? "loading…"
                  : tags.names.map((tag) => (
                      <span className="badge" key={tag}>
                        {tag}
                      </span>
                    ))}
                {tags.error ? (
                  <span className="muted">
                    {tags.error}{" "}
                    <button className="link" onClick={tags.reload}>
                      Retry tags
                    </button>
                  </span>
                ) : (
                  !tags.loading && !tags.names.length && "· None returned"
                )}
              </div>
              <p>Declared keys · {table.keys?.join(" · ") || "None returned"}</p>
              <p className="muted">
                Schema metadata modified · {table.updatedAt ? new Date(table.updatedAt).toLocaleString() : "Unknown"}
                <br />
                Data refreshed · Not reported by this API
              </p>
            </div>
          </section>
          {(enabled("O4") || enabled("X3")) && (
            <EvidencePanel
              id={id}
              workspace={ws}
              table={table}
              canSQL={canSQL}
              url={url}
              tags={tags.loading || tags.error ? undefined : tags.names}
              onOpenRun={props.onOpenRun}
            />
          )}
          <AnalysisPanel
            id={id}
            workspace={ws}
            table={table}
            highlight={column}
            canSQL={canSQL}
            onOpenInSQL={onOpenInSQL}
          />
        </>
      )}
    </div>
  );
}
