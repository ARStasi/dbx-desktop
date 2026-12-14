import { useCallback, useEffect, useRef, useState } from "react";
import { SQLService, VolumeService, type VolumeSummary } from "../../bindings/dbx-desktop";
import type { VisibilityPrefs } from "../../bindings/dbx-desktop/internal/settings/models";
import { errorText } from "../lib";
import { matches, shownCatalogs } from "../sql/catalogs";
import { filterCatalogsByVisibility } from "../workspaces/model";
import { VolIcon } from "./Icons";
import { volumeDropAttrs } from "./drop";
import { bookmarkDisplay, parseVolumePath } from "./paths";

type Load<T> = { state: "idle" | "loading" | "ready" | "error"; items: T[]; error: string };
const idle: Load<never> = { state: "idle", items: [], error: "" };
const loading: Load<never> = { state: "loading", items: [], error: "" };
const ready = <T,>(items: T[] | null | undefined): Load<T> => ({ state: "ready", items: items ?? [], error: "" });
const failed = <T,>(e: unknown): Load<T> => ({ state: "error", items: [], error: errorText(e) });

const SEP = "\u0001";
const keyOf = (...parts: string[]) => parts.join(SEP);

export function VolumeSidebar(props: {
  profile: string;
  currentPath: string;
  defaultVolume: string;
  bookmarks: string[];
  visibleCatalogs: string[];
  visibility?: VisibilityPrefs;
  onNavigate: (path: string, volumeInfo?: VolumeSummary) => void;
  onToggleBookmark: (path: string) => void;
}) {
  const { profile, currentPath, defaultVolume, bookmarks, visibleCatalogs } = props;
  const [catalogs, setCatalogs] = useState<Load<string>>(idle);
  const [schemas, setSchemas] = useState<Record<string, Load<string>>>({});
  const [volumes, setVolumes] = useState<Record<string, Load<VolumeSummary>>>({});
  const [openCatalogs, setOpenCatalogs] = useState<Set<string>>(new Set());
  const [openSchemas, setOpenSchemas] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [showAllCatalogs, setShowAllCatalogs] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const epochRef = useRef(0);

  const activeParsed = parseVolumePath(currentPath);

  useEffect(() => {
    let live = true;
    setCatalogs(loading);
    setSchemas({});
    setVolumes({});
    SQLService.ListCatalogs(profile)
      .then((list) => live && setCatalogs(ready(list)))
      .catch((e) => live && setCatalogs(failed(e)));
    return () => {
      live = false;
    };
  }, [profile, epoch]);

  const fetchSchemas = useCallback(
    (cat: string) => {
      const e = epochRef.current;
      setSchemas((m) => ({ ...m, [cat]: loading }));
      SQLService.ListSchemas(profile, cat).then(
        (list) => e === epochRef.current && setSchemas((m) => ({ ...m, [cat]: ready(list) })),
        (err) => e === epochRef.current && setSchemas((m) => ({ ...m, [cat]: failed(err) })),
      );
    },
    [profile],
  );

  const fetchVolumes = useCallback(
    (cat: string, sch: string) => {
      const e = epochRef.current;
      const k = keyOf(cat, sch);
      setVolumes((m) => ({ ...m, [k]: loading }));
      VolumeService.ListVolumes(profile, cat, sch).then(
        (list) => e === epochRef.current && setVolumes((m) => ({ ...m, [k]: ready(list) })),
        (err) => e === epochRef.current && setVolumes((m) => ({ ...m, [k]: failed(err) })),
      );
    },
    [profile],
  );

  // Auto-expand the catalog & schema of the currently open volume so the tree stays oriented.
  useEffect(() => {
    if (!activeParsed || catalogs.state !== "ready") return;
    const { catalog, schema } = activeParsed;
    if (!catalogs.items.includes(catalog)) return;
    setOpenCatalogs((prev) => (prev.has(catalog) ? prev : new Set([...prev, catalog])));
    const sk = keyOf(catalog, schema);
    setOpenSchemas((prev) => (prev.has(sk) ? prev : new Set([...prev, sk])));
  }, [activeParsed?.catalog, activeParsed?.schema, catalogs.state]);

  // Lazy-load schemas & volumes for expanded nodes.
  useEffect(() => {
    for (const c of openCatalogs) {
      if (!schemas[c]) fetchSchemas(c);
    }
  }, [openCatalogs, schemas, fetchSchemas]);

  useEffect(() => {
    for (const sk of openSchemas) {
      if (!volumes[sk]) {
        const [c, s] = sk.split(SEP);
        fetchVolumes(c, s);
      }
    }
  }, [openSchemas, volumes, fetchVolumes]);

  const toggleCatalog = (cat: string) => {
    setOpenCatalogs((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else {
        next.add(cat);
        if (schemas[cat]?.state === "error") fetchSchemas(cat);
      }
      return next;
    });
  };

  const toggleSchema = (cat: string, sch: string) => {
    const k = keyOf(cat, sch);
    setOpenSchemas((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else {
        next.add(k);
        if (volumes[k]?.state === "error") fetchVolumes(cat, sch);
      }
      return next;
    });
  };

  const reload = () => {
    epochRef.current += 1;
    setEpoch(epochRef.current);
  };

  const limited = !showAllCatalogs && visibleCatalogs.length > 0;
  const baseCatalogs = filterCatalogsByVisibility(
    limited ? shownCatalogs(catalogs.items, visibleCatalogs) : catalogs.items,
    undefined,
    showAllCatalogs ? undefined : props.visibility,
  );
  const q = filter.trim();

  const matchingCatalogs = baseCatalogs.filter((c) => {
    if (!q || matches(c, q)) return true;
    const sl = schemas[c];
    if (!sl) return false;
    return sl.items.some((s) => {
      if (matches(s, q)) return true;
      const vl = volumes[keyOf(c, s)];
      return vl?.items.some((v) => matches(v.name, q)) ?? false;
    });
  });

  // Combine default volume and bookmarks without duplicating the default volume.
  const pinnedList = [
    ...(defaultVolume ? [{ path: defaultVolume, isDefault: true }] : []),
    ...bookmarks.filter((b) => b !== defaultVolume).map((b) => ({ path: b, isDefault: false })),
  ];

  return (
    <aside className="side vol-side" aria-label="Volumes navigation">
      <div className="vol-side-section">
        <div className="vol-side-head">
          <span>Quick access</span>
        </div>
        {pinnedList.length === 0 ? (
          <div className="tree-note">
            Pin any volume or folder with <VolIcon kind="star" size={11} className="inline-star" /> to reach it quickly.
          </div>
        ) : (
          <ul className="vol-pins" role="list">
            {pinnedList.map((item) => {
              const disp = bookmarkDisplay(item.path);
              const isActive = currentPath === item.path;
              return (
                <li key={item.path}>
                  <div
                    className={isActive ? "vol-pin active" : "vol-pin"}
                    {...volumeDropAttrs(profile, item.path, "sidebar")}
                  >
                    <button
                      type="button"
                      className="vol-pin-btn"
                      title={item.path}
                      aria-current={isActive ? "location" : undefined}
                      onClick={() => props.onNavigate(item.path)}
                    >
                      <VolIcon kind={parseVolumePath(item.path)?.isRoot ? "volume" : "folder"} className="kind-volume" />
                      <span className="vol-pin-text">
                        <span className="vol-pin-title">{disp.title}</span>
                        <span className="vol-pin-sub">{disp.subtitle}</span>
                      </span>
                      {item.isDefault && <span className="vol-pill">Default</span>}
                    </button>
                    {!item.isDefault && (
                      <button
                        type="button"
                        className="vol-pin-unpin"
                        title="Unpin"
                        aria-label={`Unpin ${disp.title}`}
                        onClick={() => props.onToggleBookmark(item.path)}
                      >
                        <VolIcon kind="x" size={12} />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="vol-side-tree-wrap">
        <div className="cat-head">
          <div className="vol-side-head tight">
            <span>Unity Catalog</span>
            {visibleCatalogs.length > 0 && (
              <button
                type="button"
                className="link"
                onClick={() => setShowAllCatalogs((v) => !v)}
                title={showAllCatalogs ? "Use catalog filter from SQL view" : "Show every catalog"}
              >
                {showAllCatalogs ? "Chosen only" : "Show all"}
              </button>
            )}
          </div>
          <div className="cat-row">
            <input
              className="input small"
              type="search"
              placeholder="Filter volumes"
              aria-label="Filter catalogs, schemas, and volumes"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setFilter("")}
              disabled={catalogs.state !== "ready"}
            />
            <button type="button" className="icon-btn" title="Reload catalogs" aria-label="Reload catalogs" onClick={reload}>
              <VolIcon kind="reload" />
            </button>
          </div>
        </div>

        <div className="cat-scroll">
          {catalogs.state === "loading" || catalogs.state === "idle" ? (
            <div className="tree-note">Loading catalogs…</div>
          ) : catalogs.state === "error" ? (
            <div className="tree-note error">
              {catalogs.error}{" "}
              <button type="button" className="link" onClick={reload}>
                Retry
              </button>
            </div>
          ) : matchingCatalogs.length === 0 ? (
            <div className="tree-note">{q ? `No match for “${q}”.` : "No catalogs available."}</div>
          ) : (
            <ul className="tree" role="tree" aria-label="Unity Catalog volumes">
              {matchingCatalogs.map((cat) => {
                const catOpen = openCatalogs.has(cat) || (q !== "" && !matches(cat, q));
                const sl = schemas[cat];
                const childQ = matches(cat, q) ? "" : q;
                const listedSchemas = (sl?.items ?? []).filter((s) => {
                  if (!childQ || matches(s, childQ)) return true;
                  return volumes[keyOf(cat, s)]?.items.some((v) => matches(v.name, childQ)) ?? false;
                });

                return (
                  <li key={cat} role="treeitem" aria-expanded={catOpen}>
                    <div className="tree-row lvl-catalog" style={{ ["--depth" as string]: 0 }}>
                      <button type="button" className="tree-main" title={cat} onClick={() => toggleCatalog(cat)}>
                        <VolIcon kind="chevron" className={catOpen ? "tree-chev open" : "tree-chev"} />
                        <VolIcon kind="catalog" className="kind-catalog" />
                        <span className="tree-name">{cat}</span>
                      </button>
                    </div>
                    {catOpen && (
                      <ul role="group">
                        {!sl || sl.state === "loading" ? (
                          <li className="tree-note" style={{ ["--depth" as string]: 1 }}>
                            Loading…
                          </li>
                        ) : sl.state === "error" ? (
                          <li className="tree-note error" style={{ ["--depth" as string]: 1 }}>
                            {sl.error}{" "}
                            <button type="button" className="link" onClick={() => fetchSchemas(cat)}>
                              Retry
                            </button>
                          </li>
                        ) : listedSchemas.length === 0 ? (
                          <li className="tree-note" style={{ ["--depth" as string]: 1 }}>
                            No schemas.
                          </li>
                        ) : (
                          listedSchemas.map((sch) => {
                            const sk = keyOf(cat, sch);
                            const schOpen = openSchemas.has(sk) || (childQ !== "" && !matches(sch, childQ));
                            const vl = volumes[sk];
                            const volQ = matches(sch, childQ) ? "" : childQ;
                            const listedVols = (vl?.items ?? []).filter((v) => !volQ || matches(v.name, volQ));

                            return (
                              <li key={sk} role="treeitem" aria-expanded={schOpen}>
                                <div className="tree-row lvl-schema" style={{ ["--depth" as string]: 1 }}>
                                  <button
                                    type="button"
                                    className="tree-main"
                                    title={`${cat}.${sch}`}
                                    onClick={() => toggleSchema(cat, sch)}
                                  >
                                    <VolIcon kind="chevron" className={schOpen ? "tree-chev open" : "tree-chev"} />
                                    <VolIcon kind="schema" className="kind-schema" />
                                    <span className="tree-name">{sch}</span>
                                    {vl?.state === "ready" && (
                                      <span className="tree-count">{vl.items.length}</span>
                                    )}
                                  </button>
                                </div>
                                {schOpen && (
                                  <ul role="group">
                                    {!vl || vl.state === "loading" ? (
                                      <li className="tree-note" style={{ ["--depth" as string]: 2 }}>
                                        Loading…
                                      </li>
                                    ) : vl.state === "error" ? (
                                      <li className="tree-note error" style={{ ["--depth" as string]: 2 }}>
                                        {vl.error}{" "}
                                        <button type="button" className="link" onClick={() => fetchVolumes(cat, sch)}>
                                          Retry
                                        </button>
                                      </li>
                                    ) : listedVols.length === 0 ? (
                                      <li className="tree-note" style={{ ["--depth" as string]: 2 }}>
                                        No volumes.
                                      </li>
                                    ) : (
                                      listedVols.map((v) => {
                                        const isCurrent = activeParsed?.volumeRoot === v.rootPath;
                                        const pinned = bookmarks.includes(v.rootPath);
                                        return (
                                          <li key={v.rootPath} role="treeitem">
                                            <div
                                              className={isCurrent ? "tree-row vol-tree-active" : "tree-row"}
                                              style={{ ["--depth" as string]: 2, ["--actions" as string]: 1 }}
                                              {...volumeDropAttrs(profile, v.rootPath, "sidebar")}
                                            >
                                              <button
                                                type="button"
                                                className="tree-main"
                                                title={v.rootPath}
                                                aria-current={isCurrent ? "location" : undefined}
                                                onClick={() => props.onNavigate(v.rootPath, v)}
                                              >
                                                <span className="tree-chev" />
                                                <VolIcon kind="volume" className="kind-volume" />
                                                <span className="tree-name">{v.name}</span>
                                                {v.type === "EXTERNAL" && <span className="tree-hint">ext</span>}
                                              </button>
                                              <span className="tree-actions">
                                                <button
                                                  type="button"
                                                  className={pinned ? "tree-act star on" : "tree-act star"}
                                                  aria-label={pinned ? `Unpin ${v.name}` : `Pin ${v.name}`}
                                                  aria-pressed={pinned}
                                                  title={pinned ? "Unpin from Quick access" : "Pin to Quick access"}
                                                  onClick={() => props.onToggleBookmark(v.rootPath)}
                                                >
                                                  <VolIcon kind="star" />
                                                </button>
                                              </span>
                                            </div>
                                          </li>
                                        );
                                      })
                                    )}
                                  </ul>
                                )}
                              </li>
                            );
                          })
                        )}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </aside>
  );
}
