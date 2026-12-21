import { memo, useDeferredValue, useEffect, useMemo, useState, type ReactNode } from "react";
import type { TableRef, VolumeEntry, VolumeSummary } from "../../bindings/dbx-desktop";
import type { VisibilityPrefs } from "../../bindings/dbx-desktop/internal/settings/models";
import type { Column } from "../../bindings/dbx-desktop/internal/sqlexec/models";
import { enabled } from "../shared/features";
import { errorText, openExternal } from "../lib";
import { formatBytes } from "../volumes/paths";
import { filterCatalogsByVisibility } from "../workspaces/model";
import {
  isFavorite,
  matches,
  schemaLayout,
  shownCatalogs,
  toggleFavorite,
  volumeOpenTarget,
  type CatalogItem,
  type Favorite,
} from "./catalogs";
import {
  collapseAllNodes,
  ensureCatalogs,
  ensureColumns,
  ensureSchemas,
  ensureTables,
  ensureVolumeDir,
  ensureVolumes,
  fetchNodeChildren,
  nodeKey,
  pathKey,
  reloadCatalogs,
  saveCatalogPrefs,
  SEP,
  toggleGroup,
  toggleNode,
  toggleSection,
  useCatalogStore,
  type Load,
  type NodeKind,
  type Section,
} from "./catalogStore";

// ---------- Icons ----------

type IconKind =
  | "catalog"
  | "schema"
  | "table"
  | "view"
  | "column"
  | "volume"
  | "folder"
  | "file"
  | "chevron"
  | "insert"
  | "external"
  | "funnel"
  | "reload"
  | "collapse"
  | "help"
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
  volume: (
    <>
      <path d="M2.5 5.5 8 2.5l5.5 3v5L8 13.5l-5.5-3z" />
      <path d="M2.5 5.5 8 8.5l5.5-3M8 8.5v5" />
    </>
  ),
  folder: <path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z" />,
  file: (
    <>
      <path d="M4 2h5l3 3v9H4z" />
      <path d="M9 2v3h3" />
    </>
  ),
  chevron: <path d="M6 4l4 4-4 4" />,
  insert: (
    <>
      <path d="M2.5 8h8M7.5 5l3 3-3 3" />
      <path d="M13.5 3v10" />
    </>
  ),
  external: (
    <>
      <path d="M6.5 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3" />
      <path d="M9 2.5h4.5V7M13.5 2.5 7 9" />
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
  help: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M6.3 6.2a1.8 1.8 0 1 1 2.5 1.7c-.5.2-.8.6-.8 1.1v.4" />
      <path d="M8 11.4v.1" />
    </>
  ),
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

type Level = "catalog" | "schema" | "group" | "table" | "column" | "volume" | "folder" | "file";

function Row(props: {
  depth: number;
  level: Level;
  icon: IconKind;
  label: ReactNode;
  /** Plain name, for tooltips and accessible labels. */
  name: string;
  /** The full dotted or volume path, shown on hover. */
  path: string;
  hint?: string;
  missing?: boolean;
  /** Present on nodes that have children. */
  open?: boolean;
  onToggle?: () => void;
  onInsert?: () => void;
  insertText?: string;
  onOpenVolume?: () => void;
  favorite?: { on: boolean; toggle: () => void };
  children?: ReactNode;
}) {
  const expandable = props.onToggle !== undefined;
  const actions =
    (props.onInsert && expandable ? 1 : 0) + (props.onOpenVolume ? 1 : 0) + (props.favorite ? 1 : 0);
  const sticky =
    expandable && props.open && props.depth <= 2 && props.level !== "group" && props.level !== "folder";
  const cls = ["tree-row", `lvl-${props.level}`, sticky ? "stuck" : ""].filter(Boolean).join(" ");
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
            {props.onOpenVolume && (
              <button
                className="tree-act"
                aria-label={`Open ${props.name} in Volumes`}
                title="Open in Volumes"
                onClick={props.onOpenVolume}
              >
                <Icon kind="external" />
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

/** Everything the tree nodes read and do, shared by both sections. */
type TreeCtx = {
  schemas: Record<string, Load<string>>;
  tables: Record<string, Load<TableRef>>;
  columns: Record<string, Load<Column>>;
  volumes: Record<string, Load<VolumeSummary>>;
  volumeDirs: Record<string, Load<VolumeEntry>>;
  favorites: Favorite[];
  includeVolumes: boolean;
  isOpen: (key: string) => boolean;
  toggle: (key: string) => void;
  isGroupOpen: (groupKey: string) => boolean;
  toggleGroup: (groupKey: string) => void;
  retrySchemas: (catalog: string) => void;
  retryTables: (catalog: string, schema: string) => void;
  retryVolumes: (catalog: string, schema: string) => void;
  retryColumns: (catalog: string, schema: string, table: string) => void;
  retryVolumeDir: (dirPath: string) => void;
  flipFavorite: (catalog: string, schema?: string) => void;
  catalogExists: (catalog: string) => boolean | undefined;
  insert: (item: CatalogItem) => void;
  openVolume?: (path: string) => void;
};

function tablesMatching(t: TreeCtx, catalog: string, schema: string, q: string): TableRef[] {
  return t.tables[pathKey(catalog, schema)]?.items.filter((x) => matches(x.name, q)) ?? [];
}

function volumeEntryShown(t: TreeCtx, entry: VolumeEntry, q: string): boolean {
  if (matches(entry.name, q)) return true;
  if (!entry.isDir) return false;
  return volumeDirMatching(t, entry.path, q).length > 0;
}

function volumeDirMatching(t: TreeCtx, dirPath: string, q: string): VolumeEntry[] {
  return t.volumeDirs[dirPath]?.items.filter((e) => volumeEntryShown(t, e, q)) ?? [];
}

function volumeShown(t: TreeCtx, v: VolumeSummary, q: string): boolean {
  return matches(v.name, q) || volumeDirMatching(t, v.rootPath, q).length > 0;
}

function volumesMatching(t: TreeCtx, catalog: string, schema: string, q: string): VolumeSummary[] {
  return t.volumes[pathKey(catalog, schema)]?.items.filter((v) => volumeShown(t, v, q)) ?? [];
}

function schemaShown(t: TreeCtx, catalog: string, schema: string, q: string): boolean {
  if (matches(schema, q)) return true;
  if (tablesMatching(t, catalog, schema, q).length > 0) return true;
  if (t.includeVolumes && volumesMatching(t, catalog, schema, q).length > 0) return true;
  return false;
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
      onInsert={() => t.insert({ kind: "table", catalog, schema, table: table.name })}
      insertText={`a query on ${full}`}
    >
      <Status load={cl} depth={depth + 1} empty="No columns." onRetry={() => t.retryColumns(catalog, schema, table.name)} />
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
          onInsert={() => t.insert({ kind: "column", name: c.name })}
        />
      ))}
    </Row>
  );
}

function VolumeEntryNode(props: { t: TreeCtx; section: Section; entry: VolumeEntry; depth: number; q: string }) {
  const { t, section, entry, depth, q } = props;
  if (!entry.isDir) {
    return (
      <Row
        depth={depth}
        level="file"
        icon="file"
        label={entry.name}
        name={entry.name}
        path={entry.path}
        hint={formatBytes(entry.size)}
        onInsert={() => t.insert({ kind: "file", path: entry.path })}
        insertText={entry.path}
        onOpenVolume={t.openVolume ? () => t.openVolume!(volumeOpenTarget(entry.path, false)) : undefined}
      />
    );
  }
  const key = nodeKey(section, "d", entry.path);
  const dl = t.volumeDirs[entry.path];
  const self = matches(entry.name, q);
  const forced = q !== "" && !self;
  const childQ = self ? "" : q;
  const list = forced ? volumeDirMatching(t, entry.path, childQ) : (dl?.items ?? []);
  return (
    <Row
      depth={depth}
      level="folder"
      icon="folder"
      label={entry.name}
      name={entry.name}
      path={entry.path}
      open={t.isOpen(key) || forced}
      onToggle={() => t.toggle(key)}
      onInsert={() => t.insert({ kind: "folder", path: entry.path })}
      insertText={`a listing of ${entry.path}`}
      onOpenVolume={t.openVolume ? () => t.openVolume!(entry.path) : undefined}
    >
      <Status load={dl} depth={depth + 1} empty="Empty folder." onRetry={() => t.retryVolumeDir(entry.path)} />
      {list.map((child) => (
        <VolumeEntryNode key={child.path} t={t} section={section} entry={child} depth={depth + 1} q={childQ} />
      ))}
    </Row>
  );
}

function VolumeNode(props: { t: TreeCtx; section: Section; volume: VolumeSummary; depth: number; q: string }) {
  const { t, section, volume, depth, q } = props;
  const key = nodeKey(section, "v", volume.rootPath);
  const dl = t.volumeDirs[volume.rootPath];
  const self = matches(volume.name, q);
  const forced = q !== "" && !self;
  const childQ = self ? "" : q;
  const list = forced ? volumeDirMatching(t, volume.rootPath, childQ) : (dl?.items ?? []);
  return (
    <Row
      depth={depth}
      level="volume"
      icon="volume"
      label={volume.name}
      name={volume.name}
      path={volume.rootPath}
      hint={volume.type === "EXTERNAL" ? "ext. vol" : "volume"}
      open={t.isOpen(key) || forced}
      onToggle={() => t.toggle(key)}
      onInsert={() => t.insert({ kind: "volume", path: volume.rootPath })}
      insertText={`a listing of ${volume.rootPath}`}
      onOpenVolume={t.openVolume ? () => t.openVolume!(volume.rootPath) : undefined}
    >
      <Status load={dl} depth={depth + 1} empty="Empty volume." onRetry={() => t.retryVolumeDir(volume.rootPath)} />
      {list.map((entry) => (
        <VolumeEntryNode key={entry.path} t={t} section={section} entry={entry} depth={depth + 1} q={childQ} />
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
  const sk = pathKey(catalog, schema);
  const tl = t.tables[sk];
  const vl = t.includeVolumes ? t.volumes[sk] : undefined;
  const self = matches(schema, q) || (!!props.withCatalog && matches(catalog, q));
  // A schema shown only because some of its tables or volumes match opens to show them.
  const forced = q !== "" && !self;
  const childQ = self ? "" : q;
  const tableList = forced ? tablesMatching(t, catalog, schema, childQ) : (tl?.items ?? []);
  const volumeList = t.includeVolumes ? (forced ? volumesMatching(t, catalog, schema, childQ) : (vl?.items ?? [])) : [];
  const sl = t.schemas[catalog];

  const tablesLoading = !tl || tl.state === "idle" || tl.state === "loading";
  const volumesLoading = t.includeVolumes && (!vl || vl.state === "idle" || vl.state === "loading");

  const layout = schemaLayout({
    includeVolumes: t.includeVolumes,
    tableCount: tableList.length,
    volumeCount: volumeList.length,
    tablesError: tl?.state === "error",
    volumesError: vl?.state === "error",
  });

  const tablesGroupKey = [section, "g-tables", catalog, schema].join(SEP);
  const volumesGroupKey = [section, "g-volumes", catalog, schema].join(SEP);

  const renderSchemaChildren = () => {
    if (layout === "empty") {
      if (tablesLoading || volumesLoading) return <Note depth={depth + 1}>Loading…</Note>;
      return <Note depth={depth + 1}>{t.includeVolumes ? "No tables or volumes." : "No tables."}</Note>;
    }

    if (layout === "tables") {
      return (
        <>
          {tl?.state === "error" && (
            <Status load={tl} depth={depth + 1} empty="" onRetry={() => t.retryTables(catalog, schema)} />
          )}
          {tableList.map((x) => (
            <TableNode key={x.name} t={t} section={section} catalog={catalog} schema={schema} table={x} depth={depth + 1} />
          ))}
        </>
      );
    }

    if (layout === "volumes") {
      return (
        <>
          {vl?.state === "error" && (
            <Status load={vl} depth={depth + 1} empty="" onRetry={() => t.retryVolumes(catalog, schema)} />
          )}
          {volumeList.map((v) => (
            <VolumeNode key={v.rootPath} t={t} section={section} volume={v} depth={depth + 1} q={childQ} />
          ))}
        </>
      );
    }

    // Mixed schema: show clean collapsible Tables and Volumes groups (both open by default).
    return (
      <>
        <Row
          depth={depth + 1}
          level="group"
          icon="table"
          label="Tables"
          name={`Tables in ${catalog}.${schema}`}
          path={`Tables in ${catalog}.${schema}`}
          open={t.isGroupOpen(tablesGroupKey) || forced}
          onToggle={() => t.toggleGroup(tablesGroupKey)}
        >
          {tl?.state === "error" && (
            <Status load={tl} depth={depth + 2} empty="" onRetry={() => t.retryTables(catalog, schema)} />
          )}
          {tableList.map((x) => (
            <TableNode key={x.name} t={t} section={section} catalog={catalog} schema={schema} table={x} depth={depth + 2} />
          ))}
        </Row>
        <Row
          depth={depth + 1}
          level="group"
          icon="volume"
          label="Volumes"
          name={`Volumes in ${catalog}.${schema}`}
          path={`Volumes in ${catalog}.${schema}`}
          open={t.isGroupOpen(volumesGroupKey) || forced}
          onToggle={() => t.toggleGroup(volumesGroupKey)}
        >
          {vl?.state === "error" && (
            <Status load={vl} depth={depth + 2} empty="" onRetry={() => t.retryVolumes(catalog, schema)} />
          )}
          {volumeList.map((v) => (
            <VolumeNode key={v.rootPath} t={t} section={section} volume={v} depth={depth + 2} q={childQ} />
          ))}
        </Row>
      </>
    );
  };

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
      missing={props.withCatalog && sl?.state === "ready" && !sl.items.includes(schema)}
      open={t.isOpen(key) || forced}
      onToggle={() => t.toggle(key)}
      favorite={{ on: isFavorite(t.favorites, catalog, schema), toggle: () => t.flipFavorite(catalog, schema) }}
    >
      {renderSchemaChildren()}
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
      missing={t.catalogExists(catalog) === false}
      open={t.isOpen(key) || forced}
      onToggle={() => t.toggle(key)}
      favorite={{ on: isFavorite(t.favorites, catalog), toggle: () => t.flipFavorite(catalog) }}
    >
      <Status load={sl} depth={depth + 1} empty="No schemas you can see." onRetry={() => t.retrySchemas(catalog)} />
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

// ---------- Help ----------

const UC_DOCS = "https://docs.databricks.com/en/data-governance/unity-catalog/index.html";

/** On-demand primer on Unity Catalog's levels, in place of an always-on legend. */
function CatalogHelp(props: { includeVolumes: boolean; onClose: () => void }) {
  return (
    <div className="cat-help" role="note" aria-label="About Unity Catalog">
      <p>
        Unity Catalog names data in three levels: <code>catalog.schema.object</code>.
      </p>
      <ul>
        <li>
          <Icon kind="catalog" className="kind-catalog" />
          <span>
            <b>Catalog</b> holds schemas, often one per team or environment.
          </span>
        </li>
        <li>
          <Icon kind="schema" className="kind-schema" />
          <span>
            <b>Schema</b> groups related tables, views{props.includeVolumes ? " and volumes" : ""}.
          </span>
        </li>
        <li>
          <Icon kind="table" className="kind-table" />
          <span>
            <b>Table or view</b> is data you query with SQL. Open one to see its columns.
          </span>
        </li>
        {props.includeVolumes && (
          <li>
            <Icon kind="volume" className="kind-volume" />
            <span>
              <b>Volume</b> stores files, under <code>/Volumes/catalog/schema/volume</code>.
            </span>
          </li>
        )}
      </ul>
      <p className="muted">
        {props.includeVolumes
          ? "Click a column or file, or the insert arrow on a row, to add it at the cursor. Tables, volumes and data files come with a starter query."
          : "Click a column, or the insert arrow on a row, to add it at the cursor. Tables come with a starter query."}
      </p>
      <div className="cat-help-foot">
        <button className="link" onClick={() => openExternal(UC_DOCS)}>
          Unity Catalog docs
        </button>
        <button className="btn small" onClick={props.onClose}>
          Got it
        </button>
      </div>
    </div>
  );
}

// ---------- Panel ----------

/**
 * Unity Catalog browser: catalogs, schemas, tables/views (with columns), and
 * volumes (with folders & files) in one tree, with pinned favorites above the
 * full list. Shared per workspace across SQL and Notebooks.
 */
export const CatalogTree = memo(function CatalogTree(props: {
  profile: string;
  authEpoch?: number;
  includeVolumes?: boolean;
  visibility?: VisibilityPrefs;
  hidden?: boolean;
  /** Called with what was picked; the host turns it into text for its editor with catalogSnippet. */
  onInsert: (item: CatalogItem) => void;
  onOpenVolume?: (path: string) => void;
  onSearchAll?: (search: string) => void;
}) {
  const { profile, authEpoch = 0, includeVolumes = true, hidden = false } = props;
  const snap = useCatalogStore(profile, authEpoch);
  const [picking, setPicking] = useState(false);
  const [filter, setFilter] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);

  useEffect(() => {
    ensureCatalogs(profile, authEpoch);
  }, [profile, authEpoch]);

  // Whatever is open has its children loaded, including after a reload.
  useEffect(() => {
    for (const key of snap.open) {
      const [, kind, ...parts] = key.split(SEP) as [Section, NodeKind, ...string[]];
      fetchNodeChildren(profile, authEpoch, kind, parts, includeVolumes, false);
    }
  }, [profile, authEpoch, includeVolumes, snap.open, snap.schemas, snap.tables, snap.columns, snap.volumes, snap.volumeDirs]);

  const shown = filterCatalogsByVisibility(
    shownCatalogs(snap.all.items, snap.prefs.visible),
    undefined,
    props.visibility,
  );
  const limited =
    snap.prefs.visible.length > 0 ||
    !!props.visibility?.hideSystemCatalogs ||
    (props.visibility?.hiddenCatalogs?.length ?? 0) > 0;
  const deferredFilter = useDeferredValue(filter);
  const q = deferredFilter.trim();

  const t: TreeCtx = {
    schemas: snap.schemas,
    tables: snap.tables,
    columns: snap.columns,
    volumes: snap.volumes,
    volumeDirs: snap.volumeDirs,
    favorites: snap.prefs.favorites,
    includeVolumes,
    isOpen: (key) => snap.open.has(key),
    toggle: (key) => toggleNode(profile, authEpoch, key, includeVolumes),
    isGroupOpen: (groupKey) => !snap.closedGroups.has(groupKey),
    toggleGroup: (groupKey) => toggleGroup(profile, authEpoch, groupKey),
    retrySchemas: (c) => ensureSchemas(profile, authEpoch, c, true),
    retryTables: (c, s) => ensureTables(profile, authEpoch, c, s, true),
    retryVolumes: (c, s) => ensureVolumes(profile, authEpoch, c, s, true),
    retryColumns: (c, s, tbl) => ensureColumns(profile, authEpoch, c, s, tbl, true),
    retryVolumeDir: (dirPath) => ensureVolumeDir(profile, authEpoch, dirPath, true),
    flipFavorite: (catalog, schema) => {
      saveCatalogPrefs(profile, authEpoch, {
        ...snap.prefs,
        favorites: toggleFavorite(snap.prefs.favorites, catalog, schema),
      }).catch(() => {});
    },
    catalogExists: (catalog) => (snap.all.state === "ready" ? snap.all.items.includes(catalog) : undefined),
    insert: props.onInsert,
    openVolume: props.onOpenVolume,
  };

  if (picking && snap.all.state === "ready") {
    return (
      <div className="side-body" hidden={hidden}>
        <CatalogPicker
          all={snap.all.items}
          visible={snap.prefs.visible}
          onCancel={() => setPicking(false)}
          onSave={async (visible) => {
            await saveCatalogPrefs(profile, authEpoch, { ...snap.prefs, visible });
            setPicking(false);
          }}
        />
      </div>
    );
  }

  const favs = snap.prefs.favorites.filter((f) =>
    f.schema
      ? matches(f.catalog, q) || schemaShown(t, f.catalog, f.schema, q)
      : catalogShown(t, f.catalog, q),
  );
  const listed = shown.filter((c) => catalogShown(t, c, q));
  const unsearched = q !== "" && listed.length + favs.length > 0;

  return (
    <div className="side-body cat" hidden={hidden}>
      <div className="cat-head">
        <div className="cat-row">
          <input
            className="input small"
            type="search"
            placeholder={includeVolumes ? "Filter catalogs, tables, volumes" : "Filter catalogs, schemas, tables"}
            aria-label={includeVolumes ? "Filter catalogs, schemas, tables and volumes" : "Filter catalogs, schemas and tables"}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setFilter("")}
            disabled={snap.all.state !== "ready"}
          />
          <button
            className="icon-btn"
            aria-label="Collapse all"
            title="Collapse all"
            onClick={() => collapseAllNodes(profile, authEpoch)}
            disabled={snap.open.size === 0}
          >
            <Icon kind="collapse" />
          </button>
          <button
            className="icon-btn"
            aria-label="Reload"
            title="Reload"
            onClick={() => reloadCatalogs(profile, authEpoch)}
          >
            <Icon kind="reload" />
          </button>
          <button
            className={helpOpen ? "icon-btn on" : "icon-btn"}
            aria-label="About Unity Catalog"
            aria-expanded={helpOpen}
            title="About Unity Catalog"
            onClick={() => setHelpOpen((v) => !v)}
          >
            <Icon kind="help" />
          </button>
        </div>
        {props.onSearchAll && enabled("A1") && !props.visibility?.hiddenViews?.includes("data") && (
          <button className="link" onClick={() => props.onSearchAll?.(q)}>
            Search all visible metadata
          </button>
        )}
        {helpOpen && <CatalogHelp includeVolumes={includeVolumes} onClose={() => setHelpOpen(false)} />}
      </div>

      <div className="cat-scroll">
        {snap.all.state === "error" ? (
          <ul className="tree">
            <Status load={snap.all} depth={0} empty="" onRetry={() => reloadCatalogs(profile, authEpoch)} />
          </ul>
        ) : snap.all.state !== "ready" ? (
          <ul className="tree">
            <Note depth={0}>Loading catalogs…</Note>
          </ul>
        ) : (
          <ul className="tree" role="tree" aria-label="Unity Catalog">
            <li className="cat-section fav" role="none">
              <SectionHead
                title="Favorites"
                count={snap.prefs.favorites.length ? String(snap.prefs.favorites.length) : undefined}
                open={snap.sections.fav}
                onToggle={() => toggleSection(profile, authEpoch, "fav")}
                icon={<Icon kind="star" className="kind-star" />}
              />
              {snap.sections.fav && (
                <ul role="group">
                  {snap.prefs.favorites.length === 0 ? (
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
                count={limited ? `${shown.length} of ${snap.all.items.length}` : String(snap.all.items.length)}
                open={snap.sections.all}
                onToggle={() => toggleSection(profile, authEpoch, "all")}
              >
                <button
                  className={limited ? "icon-btn small on" : "icon-btn small"}
                  aria-label="Choose which catalogs to list"
                  title={
                    limited
                      ? `Listing ${shown.length} of ${snap.all.items.length} catalogs. Choose which to list.`
                      : "Choose which catalogs to list"
                  }
                  onClick={() => setPicking(true)}
                >
                  <Icon kind="funnel" />
                </button>
              </SectionHead>
              {snap.sections.all && (
                <ul role="group">
                  {snap.all.items.length === 0 ? (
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
    </div>
  );
});
