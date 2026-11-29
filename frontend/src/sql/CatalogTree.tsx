import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SQLService, type TableRef } from "../../bindings/dbx-desktop";
import type { Column } from "../../bindings/dbx-desktop/internal/sqlexec/models";
import { errorText } from "../lib";
import { isFavorite, matches, pickCurrent, shownCatalogs, toggleFavorite, type Favorite } from "./catalogs";
import { qualified, quoteIdent } from "./csv";

type Load<T> = { state: "idle" | "loading" | "ready" | "error"; items: T[]; error: string };

const idle = { state: "idle" as const, items: [], error: "" };
const loading = { state: "loading" as const, items: [], error: "" };

type Prefs = { visible: string[]; current: string; favorites: Favorite[] };

// ---------- Icons ----------

type IconKind =
  | "catalog"
  | "schema"
  | "table"
  | "view"
  | "column"
  | "chevron"
  | "insert"
  | "funnel"
  | "reload"
  | "collapse"
  | "star";

const paths: Record<IconKind, ReactNode> = {
  catalog: (
    <>
      <ellipse cx="8" cy="4" rx="5" ry="2" />
      <path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4" />
      <path d="M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" />
    </>
  ),
  schema: (
    <>
      <path d="M2 5.5 8 2.5l6 3-6 3z" />
      <path d="M2 8.5l6 3 6-3" />
      <path d="M2 11.5l6 3 6-3" />
    </>
  ),
  table: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M2 6.5h12M6.5 6.5V13" />
    </>
  ),
  view: (
    <>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  column: <rect x="5.5" y="2.5" width="5" height="11" rx="1" />,
  chevron: <path d="M6 4l4 4-4 4" />,
  insert: (
    <>
      <path d="M2.5 8h8M7.5 5l3 3-3 3" />
      <path d="M13.5 3v10" />
    </>
  ),
  funnel: <path d="M2.5 3h11l-4.25 5v4.5l-2.5 1V8z" />,
  reload: (
    <>
      <path d="M13 8a5 5 0 1 1-1.46-3.54" />
      <path d="M13 2.5V5h-2.5" />
    </>
  ),
  collapse: <path d="M4.5 2.5 8 5.5l3.5-3M4.5 13.5 8 10.5l3.5 3" />,
  star: <path d="M8 1.9l1.85 3.8 4.15.6-3 2.95.7 4.15L8 11.45 4.3 13.4l.7-4.15-3-2.95 4.15-.6z" />,
};

function Icon(props: { kind: IconKind; className?: string }) {
  return (
    <svg
      className={`icon ${props.className ?? ""}`}
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[props.kind]}
    </svg>
  );
}

// ---------- Tree rows ----------

type Level = "catalog" | "schema" | "table" | "column";

function Row(props: {
  depth: number;
  level: Level;
  icon: IconKind;
  label: ReactNode;
  /** Plain name, for tooltips and accessible labels. */
  name: string;
  /** The full dotted path, shown on hover. */
  path: string;
  hint?: string;
  count?: number;
  missing?: boolean;
  /** Present on nodes that have children. */
  open?: boolean;
  onToggle?: () => void;
  onInsert?: () => void;
  insertText?: string;
  favorite?: { on: boolean; toggle: () => void };
  children?: ReactNode;
}) {
  const expandable = props.onToggle !== undefined;
  const actions = (props.onInsert && expandable ? 1 : 0) + (props.favorite ? 1 : 0);
  const cls = ["tree-row", `lvl-${props.level}`, expandable && props.open ? "stuck" : ""].filter(Boolean).join(" ");
  return (
    <li role="treeitem" aria-expanded={expandable ? props.open : undefined}>
      <div className={cls} style={{ ["--depth" as string]: props.depth, ["--actions" as string]: actions }}>
        <button
          className="tree-main"
          onClick={expandable ? props.onToggle : props.onInsert}
          title={expandable ? props.path : `Insert ${props.insertText ?? props.name}`}
        >
          {expandable ? (
            <Icon kind="chevron" className={props.open ? "tree-chev open" : "tree-chev"} />
          ) : (
            <span className="tree-chev" />
          )}
          <Icon kind={props.icon} className={`kind-${props.icon}`} />
          <span className="tree-name">{props.label}</span>
          {props.missing && <span className="tree-hint">not found</span>}
          {props.hint && <span className="tree-hint">{props.hint}</span>}
          {props.count !== undefined && (
            <span className="tree-count" aria-label={`${props.count} items`}>
              {props.count}
            </span>
          )}
        </button>
        {actions > 0 && (
          <span className="tree-actions">
            {props.onInsert && expandable && (
              <button
                className="tree-act"
                aria-label={`Insert ${props.name}`}
                title={`Insert ${props.insertText ?? props.name}`}
                onClick={props.onInsert}
              >
                <Icon kind="insert" />
              </button>
            )}
            {props.favorite && (
              <button
                className={props.favorite.on ? "tree-act star on" : "tree-act star"}
                aria-label={props.favorite.on ? `Unpin ${props.name} from favorites` : `Pin ${props.name} to favorites`}
                aria-pressed={props.favorite.on}
                title={props.favorite.on ? "Remove from favorites" : "Add to favorites"}
                onClick={props.favorite.toggle}
              >
                <Icon kind="star" />
              </button>
            )}
          </span>
        )}
      </div>
      {expandable && props.open && <ul role="group">{props.children}</ul>}
    </li>
  );
}

function Note(props: { depth: number; error?: boolean; children: ReactNode }) {
  return (
    <li className={props.error ? "tree-note error" : "tree-note"} style={{ ["--depth" as string]: props.depth }}>
      {props.children}
    </li>
  );
}

function Status<T>(props: { load: Load<T> | undefined; depth: number; empty: string; onRetry: () => void }) {
  const load = props.load;
  if (!load || load.state === "loading" || load.state === "idle") return <Note depth={props.depth}>Loading…</Note>;
  if (load.state === "error") {
    return (
      <Note depth={props.depth} error>
        {load.error}{" "}
        <button className="link" onClick={props.onRetry}>
          Retry
        </button>
      </Note>
    );
  }
  if (load.items.length === 0) return <Note depth={props.depth}>{props.empty}</Note>;
  return null;
}

// ---------- Choosing catalogs ----------

function CatalogPicker(props: {
  all: string[];
  visible: string[];
  onCancel: () => void;
  onSave: (visible: string[]) => Promise<void>;
}) {
  const [some, setSome] = useState(props.visible.length > 0);
  const [ticked, setTicked] = useState<Set<string>>(new Set(props.visible));
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Saved catalogs that no longer exist stay listed so they can be unticked.
  const names = useMemo(() => {
    const missing = props.visible.filter((v) => !props.all.includes(v));
    return [...props.all, ...missing];
  }, [props.all, props.visible]);
  const listed = names.filter((n) => matches(n, search));

  const flip = (name: string) => {
    const next = new Set(ticked);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setTicked(next);
  };

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await props.onSave(some ? names.filter((n) => ticked.has(n)) : []);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <div className="cat-picker">
      <div className="cat-picker-head">
        <strong>Catalogs to list</strong>
        <span className="muted">Saved for this workspace. Favorites are always shown.</span>
      </div>
      <div className="cat-mode" role="radiogroup" aria-label="Catalogs to list">
        <label>
          <input type="radio" name="cat-mode" checked={!some} onChange={() => setSome(false)} />
          All catalogs
        </label>
        <label>
          <input type="radio" name="cat-mode" checked={some} onChange={() => setSome(true)} />
          Only these
        </label>
      </div>
      {some && (
        <>
          <div className="cat-picker-tools">
            <input
              className="input small"
              type="search"
              placeholder="Find a catalog"
              aria-label="Find a catalog"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="cat-picker-meta">
            <span className="muted">{ticked.size} selected</span>
            <span>
              <button className="link" onClick={() => setTicked(new Set([...ticked, ...listed]))}>
                Select {search ? "matches" : "all"}
              </button>{" "}
              ·{" "}
              <button className="link" onClick={() => setTicked(new Set())}>
                Clear
              </button>
            </span>
          </div>
          <ul className="cat-list">
            {listed.map((n) => (
              <li key={n}>
                <label title={n}>
                  <input type="checkbox" checked={ticked.has(n)} onChange={() => flip(n)} />
                  <Icon kind="catalog" className="kind-catalog" />
                  <span className="tree-name">{n}</span>
                  {!props.all.includes(n) && <span className="tree-hint">not found</span>}
                </label>
              </li>
            ))}
            {listed.length === 0 && <li className="tree-note">No catalog matches “{search}”.</li>}
          </ul>
        </>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <div className="cat-picker-foot">
        <button className="btn small" onClick={props.onCancel} disabled={busy}>
          Cancel
        </button>
        <button className="btn small primary" onClick={save} disabled={busy || (some && ticked.size === 0)}>
          Save
        </button>
      </div>
    </div>
  );
}

// ---------- The tree ----------

type Section = "fav" | "all";
type NodeKind = "c" | "s" | "t";

const SEP = "\u0001";
const pathKey = (...parts: string[]) => parts.join(SEP);
/** Open state is kept per section, so expanding a favorite leaves the full list alone. */
const nodeKey = (section: Section, kind: NodeKind, ...parts: string[]) => [section, kind, ...parts].join(SEP);

const ready = <T,>(items: T[] | null | undefined): Load<T> => ({ state: "ready", items: items ?? [], error: "" });
const failed = <T,>(e: unknown): Load<T> => ({ state: "error", items: [], error: errorText(e) });

/** Everything the tree nodes read and do, shared by both sections. */
type TreeCtx = {
  schemas: Record<string, Load<string>>;
  tables: Record<string, Load<TableRef>>;
  columns: Record<string, Load<Column>>;
  favorites: Favorite[];
  isOpen: (key: string) => boolean;
  toggle: (key: string) => void;
  retry: (kind: NodeKind, ...parts: string[]) => void;
  flipFavorite: (catalog: string, schema?: string) => void;
  catalogExists: (catalog: string) => boolean | undefined;
  insert: (text: string) => void;
};

function tablesMatching(t: TreeCtx, catalog: string, schema: string, q: string): TableRef[] {
  return t.tables[pathKey(catalog, schema)]?.items.filter((x) => matches(x.name, q)) ?? [];
}

function schemaShown(t: TreeCtx, catalog: string, schema: string, q: string): boolean {
  return matches(schema, q) || tablesMatching(t, catalog, schema, q).length > 0;
}

function catalogShown(t: TreeCtx, catalog: string, q: string): boolean {
  return matches(catalog, q) || (t.schemas[catalog]?.items.some((s) => schemaShown(t, catalog, s, q)) ?? false);
}

function TableNode(props: { t: TreeCtx; section: Section; catalog: string; schema: string; table: TableRef; depth: number }) {
  const { t, section, catalog, schema, table, depth } = props;
  const key = nodeKey(section, "t", catalog, schema, table.name);
  const cl = t.columns[pathKey(catalog, schema, table.name)];
  const isView = table.type === "VIEW" || table.type === "MATERIALIZED_VIEW";
  const full = [catalog, schema, table.name].join(".");
  return (
    <Row
      depth={depth}
      level="table"
      icon={isView ? "view" : "table"}
      label={table.name}
      name={table.name}
      path={full}
      hint={table.type === "MATERIALIZED_VIEW" ? "mat. view" : isView ? "view" : undefined}
      open={t.isOpen(key)}
      onToggle={() => t.toggle(key)}
      onInsert={() => t.insert(qualified(catalog, schema, table.name))}
      insertText={full}
    >
      <Status load={cl} depth={depth + 1} empty="No columns." onRetry={() => t.retry("t", catalog, schema, table.name)} />
      {cl?.items.map((c) => (
        <Row
          key={c.name}
          depth={depth + 1}
          level="column"
          icon="column"
          label={c.name}
          name={c.name}
          path={`${full}.${c.name}`}
          hint={c.type}
          onInsert={() => t.insert(quoteIdent(c.name))}
        />
      ))}
    </Row>
  );
}

function SchemaNode(props: {
  t: TreeCtx;
  section: Section;
  catalog: string;
  schema: string;
  depth: number;
  q: string;
  /** Favorites show which catalog a pinned schema lives in. */
  withCatalog?: boolean;
}) {
  const { t, section, catalog, schema, depth, q } = props;
  const key = nodeKey(section, "s", catalog, schema);
  const tl = t.tables[pathKey(catalog, schema)];
  const self = matches(schema, q) || (!!props.withCatalog && matches(catalog, q));
  // A schema shown only because some of its tables match opens to show them.
  const forced = q !== "" && !self;
  const list = forced ? tablesMatching(t, catalog, schema, q) : (tl?.items ?? []);
  const sl = t.schemas[catalog];
  return (
    <Row
      depth={depth}
      level="schema"
      icon="schema"
      label={
        props.withCatalog ? (
          <>
            <span className="tree-parent">{catalog}</span>
            <span className="tree-sep">/</span>
            {schema}
          </>
        ) : (
          schema
        )
      }
      name={`${catalog}.${schema}`}
      path={`${catalog}.${schema}`}
      count={tl?.state === "ready" ? tl.items.length : undefined}
      missing={props.withCatalog && sl?.state === "ready" && !sl.items.includes(schema)}
      open={t.isOpen(key) || forced}
      onToggle={() => t.toggle(key)}
      onInsert={() => t.insert(qualified(catalog, schema))}
      insertText={`${catalog}.${schema}`}
      favorite={{ on: isFavorite(t.favorites, catalog, schema), toggle: () => t.flipFavorite(catalog, schema) }}
    >
      <Status load={tl} depth={depth + 1} empty="No tables." onRetry={() => t.retry("s", catalog, schema)} />
      {list.map((x) => (
        <TableNode key={x.name} t={t} section={section} catalog={catalog} schema={schema} table={x} depth={depth + 1} />
      ))}
    </Row>
  );
}

function CatalogNode(props: { t: TreeCtx; section: Section; catalog: string; depth: number; q: string }) {
  const { t, section, catalog, depth, q } = props;
  const key = nodeKey(section, "c", catalog);
  const sl = t.schemas[catalog];
  const self = matches(catalog, q);
  const forced = q !== "" && !self;
  // A matching catalog shows all of its schemas; otherwise only the ones that match.
  const childQ = self ? "" : q;
  const list = (sl?.items ?? []).filter((s) => schemaShown(t, catalog, s, childQ));
  return (
    <Row
      depth={depth}
      level="catalog"
      icon="catalog"
      label={catalog}
      name={catalog}
      path={catalog}
      count={sl?.state === "ready" ? sl.items.length : undefined}
      missing={t.catalogExists(catalog) === false}
      open={t.isOpen(key) || forced}
      onToggle={() => t.toggle(key)}
      onInsert={() => t.insert(qualified(catalog))}
      insertText={catalog}
      favorite={{ on: isFavorite(t.favorites, catalog), toggle: () => t.flipFavorite(catalog) }}
    >
      <Status load={sl} depth={depth + 1} empty="No schemas you can see." onRetry={() => t.retry("c", catalog)} />
      {list.map((s) => (
        <SchemaNode key={s} t={t} section={section} catalog={catalog} schema={s} depth={depth + 1} q={childQ} />
      ))}
    </Row>
  );
}

function SectionHead(props: {
  title: string;
  count?: string;
  open: boolean;
  onToggle: () => void;
  icon?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="cat-section-head">
      <button className="cat-section-toggle" aria-expanded={props.open} onClick={props.onToggle}>
        <Icon kind="chevron" className={props.open ? "tree-chev open" : "tree-chev"} />
        {props.icon}
        <span>{props.title}</span>
        {props.count && <span className="cat-section-count">{props.count}</span>}
      </button>
      {props.children}
    </div>
  );
}

// ---------- Panel ----------

/**
 * Unity Catalog browser: catalogs, schemas, tables and columns in one tree,
 * with pinned favorites above the full list. Children load as they are opened.
 */
export function CatalogTree(props: { profile: string; onInsert: (text: string) => void }) {
  const { profile } = props;
  const [all, setAll] = useState<Load<string>>(idle);
  const [prefs, setPrefs] = useState<Prefs>({ visible: [], current: "", favorites: [] });
  const [epoch, setEpoch] = useState(0);
  const epochRef = useRef(0);
  const primed = useRef(false);
  const [picking, setPicking] = useState(false);
  const [filter, setFilter] = useState("");
  const [schemas, setSchemas] = useState<Record<string, Load<string>>>({});
  const [tables, setTables] = useState<Record<string, Load<TableRef>>>({});
  const [columns, setColumns] = useState<Record<string, Load<Column>>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [sections, setSections] = useState<Record<Section, boolean>>({ fav: true, all: true });

  useEffect(() => {
    let live = true;
    setAll(loading);
    setSchemas({});
    setTables({});
    setColumns({});
    const saved = SQLService.CatalogPrefs(profile).catch(() => ({ visible: [], current: "", favorites: [] }));
    Promise.all([SQLService.ListCatalogs(profile), saved])
      .then(([items, p]) => {
        if (!live) return;
        const next: Prefs = {
          visible: p.visible ?? [],
          current: p.current ?? "",
          favorites: (p.favorites ?? []).map((f) => (f.schema ? { catalog: f.catalog, schema: f.schema } : { catalog: f.catalog })),
        };
        setPrefs(next);
        setAll(ready(items));
        // On first load, open the catalog that was open last time.
        if (!primed.current) {
          primed.current = true;
          const current = pickCurrent(shownCatalogs(items ?? [], next.visible), next.current);
          if (current) setOpen(new Set([nodeKey("all", "c", current)]));
        }
      })
      .catch((e) => live && setAll(failed(e)));
    return () => {
      live = false;
    };
  }, [profile, epoch]);

  const fetchSchemas = useCallback(
    (catalog: string) => {
      const e = epochRef.current;
      const set = (l: Load<string>) => e === epochRef.current && setSchemas((m) => ({ ...m, [catalog]: l }));
      setSchemas((m) => ({ ...m, [catalog]: loading }));
      SQLService.ListSchemas(profile, catalog).then((x) => set(ready(x)), (err) => set(failed(err)));
    },
    [profile],
  );

  const fetchTables = useCallback(
    (catalog: string, schema: string) => {
      const e = epochRef.current;
      const k = pathKey(catalog, schema);
      const set = (l: Load<TableRef>) => e === epochRef.current && setTables((m) => ({ ...m, [k]: l }));
      setTables((m) => ({ ...m, [k]: loading }));
      SQLService.ListTables(profile, catalog, schema).then((x) => set(ready(x)), (err) => set(failed(err)));
    },
    [profile],
  );

  const fetchColumns = useCallback(
    (catalog: string, schema: string, table: string) => {
      const e = epochRef.current;
      const k = pathKey(catalog, schema, table);
      const set = (l: Load<Column>) => e === epochRef.current && setColumns((m) => ({ ...m, [k]: l }));
      setColumns((m) => ({ ...m, [k]: loading }));
      SQLService.TableColumns(profile, [catalog, schema, table].join("."))
        .then((x) => set(ready(x)), (err) => set(failed(err)));
    },
    [profile],
  );

  const fetchNode = useCallback(
    (kind: NodeKind, parts: string[]) => {
      if (kind === "c") fetchSchemas(parts[0]);
      else if (kind === "s") fetchTables(parts[0], parts[1]);
      else fetchColumns(parts[0], parts[1], parts[2]);
    },
    [fetchSchemas, fetchTables, fetchColumns],
  );

  const loadOf = (kind: NodeKind, parts: string[]): Load<unknown> | undefined =>
    kind === "c" ? schemas[parts[0]] : kind === "s" ? tables[pathKey(...parts)] : columns[pathKey(...parts)];

  // Whatever is open has its children loaded, including after a reload.
  useEffect(() => {
    for (const key of open) {
      const [, kind, ...parts] = key.split(SEP) as [Section, NodeKind, ...string[]];
      if (!loadOf(kind, parts)) fetchNode(kind, parts);
    }
  });

  const save = (next: Prefs) => {
    const prev = prefs;
    setPrefs(next);
    return SQLService.SaveCatalogPrefs(profile, next).catch((e) => {
      setPrefs(prev);
      throw e;
    });
  };

  const reload = () => {
    epochRef.current += 1;
    setEpoch(epochRef.current);
  };

  const shown = shownCatalogs(all.items, prefs.visible);
  const limited = prefs.visible.length > 0;
  const q = filter.trim();

  const t: TreeCtx = {
    schemas,
    tables,
    columns,
    favorites: prefs.favorites,
    isOpen: (key) => open.has(key),
    toggle: (key) => {
      const [, kind, ...parts] = key.split(SEP) as [Section, NodeKind, ...string[]];
      const opening = !open.has(key);
      const next = new Set(open);
      if (opening) next.add(key);
      else next.delete(key);
      setOpen(next);
      if (opening && loadOf(kind, parts)?.state === "error") fetchNode(kind, parts);
      if (opening && kind === "c" && parts[0] !== prefs.current) save({ ...prefs, current: parts[0] }).catch(() => {});
    },
    retry: (kind, ...parts) => fetchNode(kind, parts),
    flipFavorite: (catalog, schema) => {
      save({ ...prefs, favorites: toggleFavorite(prefs.favorites, catalog, schema) }).catch(() => {});
    },
    catalogExists: (catalog) => (all.state === "ready" ? all.items.includes(catalog) : undefined),
    insert: props.onInsert,
  };

  if (picking && all.state === "ready") {
    return (
      <div className="side-body">
        <CatalogPicker
          all={all.items}
          visible={prefs.visible}
          onCancel={() => setPicking(false)}
          onSave={async (visible) => {
            await save({ ...prefs, visible });
            setPicking(false);
          }}
        />
      </div>
    );
  }

  const favs = prefs.favorites.filter((f) =>
    f.schema
      ? matches(f.catalog, q) || schemaShown(t, f.catalog, f.schema, q)
      : catalogShown(t, f.catalog, q),
  );
  const listed = shown.filter((c) => catalogShown(t, c, q));
  const unsearched = q !== "" && listed.length + favs.length > 0;

  return (
    <div className="side-body cat">
      <div className="cat-head">
        <div className="cat-row">
          <input
            className="input small"
            type="search"
            placeholder="Filter catalogs, schemas, tables"
            aria-label="Filter catalogs, schemas and tables"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setFilter("")}
            disabled={all.state !== "ready"}
          />
          <button
            className="icon-btn"
            aria-label="Collapse all"
            title="Collapse all"
            onClick={() => setOpen(new Set())}
            disabled={open.size === 0}
          >
            <Icon kind="collapse" />
          </button>
          <button className="icon-btn" aria-label="Reload" title="Reload" onClick={reload}>
            <Icon kind="reload" />
          </button>
        </div>
        <div className="cat-legend" aria-hidden="true">
          <span className="lvl-catalog">
            <Icon kind="catalog" className="kind-catalog" />
            Catalog
          </span>
          <span className="cat-legend-sep">›</span>
          <span className="lvl-schema">
            <Icon kind="schema" className="kind-schema" />
            Schema
          </span>
          <span className="cat-legend-sep">›</span>
          <span>
            <Icon kind="table" className="kind-table" />
            Table
          </span>
          <span className="cat-legend-sep">›</span>
          <span>
            <Icon kind="column" className="kind-column" />
            Column
          </span>
        </div>
      </div>

      <div className="cat-scroll">
        {all.state === "error" ? (
          <ul className="tree">
            <Status load={all} depth={0} empty="" onRetry={reload} />
          </ul>
        ) : all.state !== "ready" ? (
          <ul className="tree">
            <Note depth={0}>Loading catalogs…</Note>
          </ul>
        ) : (
          <ul className="tree" role="tree" aria-label="Unity Catalog">
            <li className="cat-section fav" role="none">
              <SectionHead
                title="Favorites"
                count={prefs.favorites.length ? String(prefs.favorites.length) : undefined}
                open={sections.fav}
                onToggle={() => setSections((s) => ({ ...s, fav: !s.fav }))}
                icon={<Icon kind="star" className="kind-star" />}
              />
              {sections.fav && (
                <ul role="group">
                  {prefs.favorites.length === 0 ? (
                    <Note depth={0}>
                      Hover a catalog or schema and click <Icon kind="star" className="inline-star" /> to pin it here.
                    </Note>
                  ) : favs.length === 0 ? (
                    <Note depth={0}>No favorites match “{q}”.</Note>
                  ) : (
                    favs.map((f) =>
                      f.schema ? (
                        <SchemaNode
                          key={`${f.catalog}${SEP}${f.schema}`}
                          t={t}
                          section="fav"
                          catalog={f.catalog}
                          schema={f.schema}
                          depth={0}
                          q={q}
                          withCatalog
                        />
                      ) : (
                        <CatalogNode key={f.catalog} t={t} section="fav" catalog={f.catalog} depth={0} q={q} />
                      ),
                    )
                  )}
                </ul>
              )}
            </li>
            <li className="cat-section" role="none">
              <SectionHead
                title={limited ? "Chosen catalogs" : "All catalogs"}
                count={limited ? `${shown.length} of ${all.items.length}` : String(all.items.length)}
                open={sections.all}
                onToggle={() => setSections((s) => ({ ...s, all: !s.all }))}
              >
                <button
                  className={limited ? "icon-btn small on" : "icon-btn small"}
                  aria-label="Choose which catalogs to list"
                  title={
                    limited
                      ? `Listing ${shown.length} of ${all.items.length} catalogs. Choose which to list.`
                      : "Choose which catalogs to list"
                  }
                  onClick={() => setPicking(true)}
                >
                  <Icon kind="funnel" />
                </button>
              </SectionHead>
              {sections.all && (
                <ul role="group">
                  {all.items.length === 0 ? (
                    <Note depth={0}>No catalogs you can see in this workspace.</Note>
                  ) : shown.length === 0 ? (
                    <Note depth={0}>
                      None of the catalogs chosen for this workspace exist.{" "}
                      <button className="link" onClick={() => setPicking(true)}>
                        Choose catalogs
                      </button>
                    </Note>
                  ) : listed.length === 0 ? (
                    <Note depth={0}>Nothing matches “{q}”.</Note>
                  ) : (
                    listed.map((c) => <CatalogNode key={c} t={t} section="all" catalog={c} depth={0} q={q} />)
                  )}
                </ul>
              )}
            </li>
          </ul>
        )}
        {unsearched && <p className="cat-tip muted">Only catalogs and schemas you have opened are searched.</p>}
      </div>
      <p className="cat-tip muted">Click a column, or the insert arrow on a row, to add its name.</p>
    </div>
  );
}
