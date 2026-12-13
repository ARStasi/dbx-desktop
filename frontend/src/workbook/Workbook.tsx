import { useEffect, useRef, useState } from "react";
import {
  SQLService,
  WorkspaceService,
  type Warehouse,
  type Workspace,
  type WorkbookFile,
} from "../../bindings/dbx-desktop";
import type { Result } from "../../bindings/dbx-desktop/internal/sqlexec/models";
import { useAllCapabilities } from "../access/useCapabilities";
import { ConfirmDialog } from "../dialogs";
import { errorText } from "../lib";
import { Markdown } from "../notebook/Markdown";
import { enabled } from "../shared/features";
import { ExploreResult } from "../sql/ExploreResult";
import { initialLayout, numeric, schemaKey, type Layout } from "../sql/explore";
import {
  blankBook,
  change,
  definition,
  queryGroups,
  queryKey,
  section,
  type Book,
  type Section,
  type Parameter,
} from "./model";
import "./workbook.css";

type Snapshot = { key: string; at: number; prior?: number; result: Result; origin: string };
type Review =
  { kind: "refresh"; ids: string[] } | { kind: "save"; file: WorkbookFile } | { kind: "discard"; action: () => void };
export type Seed = { sql: string; layout?: Layout; result?: Result; at?: number; origin?: string };
export function Workbook({
  workspace: ws,
  warehouses,
  seed,
  onClose,
  recent,
}: {
  recent?: { id: string; path: string };
  workspace: Workspace;
  warehouses: Warehouse[];
  seed: Seed;
  onClose: () => void;
}) {
  const profile = ws.profile.name;
  const caps = useAllCapabilities()[profile]?.caps;
  const [book, setBook] = useState<Book>(() => {
    const b = blankBook(seed.sql);
    if (seed.layout && seed.layout.view !== "Grid")
      b.sections.push({
        ...section(seed.layout.view === "Chart" ? "chart" : "pivot", b.sections[0].id),
        visual: seed.layout.visual,
        schema: seed.layout.schema,
      });
    return b;
  });
  const [file, setFile] = useState<WorkbookFile>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [bound, bind] = useState("");
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState<string[]>([]);
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, Snapshot>>(() =>
    seed.result
      ? { [book.sections[0].id]: { result: seed.result, key: "imported", at: seed.at!, origin: seed.origin! } }
      : {},
  );
  const [layouts, setLayouts] = useState<Record<string, Layout>>({});
  const [unsupported, setUnsupported] = useState("");
  const active = useRef<ReturnType<typeof WorkspaceService.RunWorkbook>>();
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
      void active.current?.cancel();
    },
    [],
  );
  const queries = book.sections.filter((s) => s.kind === "query");
  const selected = warehouses.find((w) => w.id === bound && w.state === "RUNNING");
  const identity = { profile, user: caps?.user ?? "", workspaceId: caps?.workspaceId ?? "" };
  const binding = JSON.stringify([identity, bound, ws.meta.execution]);
  const busy = pending.length > 0;
  const inputs = book.parameters.map((p) => ({
    ...p,
    value: typeof values[p.name] === "string" ? values[p.name] : "",
  }));
  const baseline = useRef(seed.sql ? "" : JSON.stringify(definition(book), null, 2));
  const dirty = JSON.stringify(definition(book), null, 2) !== (file?.content ?? baseline.current);
  const discard = (action: () => void) => (dirty && !unsupported ? setReview({ kind: "discard", action }) : action());
  const edit = (id: string, patch: Partial<Section>) =>
    setBook((b) => ({ ...b, sections: b.sections.map((s) => (s.id === id ? { ...s, ...patch } : s)) }));
  const add = (s: Section) => setBook({ ...book, sections: [...book.sections, s] });
  const move = (index: number, direction: number) => {
    const sections = book.sections.slice();
    const target = index + direction;
    [sections[target], sections[index]] = [sections[index], sections[target]];
    setBook({ ...book, sections });
  };
  const replace = (b: Book, f?: WorkbookFile) => {
    baseline.current = JSON.stringify(definition(b), null, 2);
    setBook(b);
    setFile(f);
    setLayouts({});
    setResults({});
    setValues({});
    setFailures({});
    setUnsupported("");
    bind("");
    setError("");
  };
  const open = async (path = "") => {
    try {
      const f = await SQLService.OpenWorkbook(identity, path);
      if (!f.path) return;
      const raw = JSON.parse(f.content);
      if (raw.version !== 1) {
        setUnsupported(f.content);
        setError("Unsupported version. Opened as read-only text.");
        return;
      }
      replace(definition(raw), f);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const consumed = useRef("");
  useEffect(() => {
    if (!recent?.path || recent.id === consumed.current) return;
    consumed.current = recent.id;
    if (busy) {
      setError("Stop the current refresh before opening a different workbook.");
      return;
    }
    if (file?.path !== recent.path) discard(() => open(recent.path));
  }, [recent]);
  const save = async (f: WorkbookFile) => {
    try {
      const saved = await SQLService.SaveWorkbook(identity, f);
      if (saved.path) {
        setFile(saved);
        setError("");
      }
    } catch (e) {
      setError(errorText(e));
    }
  };
  const saveReview = (as: boolean) => {
    const content = JSON.stringify(definition(book), null, 2);
    if (
      /(?:dapi[a-z0-9]{20,}|-----BEGIN [^\n]*PRIVATE KEY|(?:password|token|secret)\s*[:=]\s*['"][^'"]+['"])/i.test(
        content,
      )
    ) {
      setError("Remove possible credentials before saving.");
      return;
    }
    setReview({
      kind: "save",
      file: { path: as ? "" : (file?.path ?? ""), digest: as ? "" : (file?.digest ?? ""), content },
    });
  };
  const refresh = async (ids: string[]) => {
    if (!selected || !identity.workspaceId || !identity.user || busy || active.current) return;
    const epoch = ++generation.current;
    setError("");
    setPending(ids);
    for (const [key, group] of queryGroups(book, ids, values, binding)) {
      if (epoch !== generation.current) return;
      const call = WorkspaceService.RunWorkbook({
        identity,
        warehouse: bound,
        statement: group[0].text,
        inputs,
        approved: true,
      });
      active.current = call;
      try {
        const result = await call;
        if (epoch !== generation.current) return;
        const at = Date.now() - result.durationMs;
        setResults((prev) => {
          const next = { ...prev };
          for (const q of group)
            next[q.id] = { key, at, prior: prev[q.id]?.at, result, origin: profile + " / " + selected.name };
          return next;
        });
        setFailures((prev) => ({ ...prev, ...Object.fromEntries(group.map((q) => [q.id, ""])) }));
      } catch (e) {
        if (epoch !== generation.current) return;
        setFailures((prev) => ({ ...prev, ...Object.fromEntries(group.map((q) => [q.id, errorText(e)])) }));
      } finally {
        if (epoch === generation.current) {
          active.current = undefined;
          setPending((cur) => cur.filter((id) => !group.some((q) => q.id === id)));
        }
      }
    }
  };
  const stop = () => {
    generation.current++;
    void active.current?.cancel();
    active.current = undefined;
    setFailures((prev) => ({ ...prev, ...Object.fromEntries(pending.map((id) => [id, "Refresh cancelled."])) }));
    setPending([]);
  };
  const parameter = (i: number, patch: Partial<Parameter>) =>
    setBook({ ...book, parameters: book.parameters.map((p, j) => (i === j ? { ...p, ...patch } : p)) });
  const reviewRefresh = (ids: string[]) => setReview({ kind: "refresh", ids });
  const ready = !!selected && !!identity.workspaceId && !caps?.authError && !!identity.user;
  return (
    <section className="book" aria-label="Analysis workbook">
      <div className="book-tools">
        <strong>Workbook</strong>
        <button className="btn small" disabled={busy} onClick={() => discard(() => replace(blankBook()))}>
          New
        </button>
        <button className="btn small" disabled={busy} onClick={() => discard(open)}>
          Open…
        </button>
        {!unsupported && (
          <>
            <button className="btn small" disabled={busy} onClick={() => saveReview(false)}>
              Save
            </button>
            <button className="btn small" disabled={busy} onClick={() => saveReview(true)}>
              Save as…
            </button>
            <select
              className="input"
              aria-label="Bind warehouse"
              value={bound}
              disabled={busy}
              onChange={(e) => bind(e.target.value)}
            >
              <option value="">Bind a running warehouse</option>
              {warehouses
                .filter((w) => w.state === "RUNNING")
                .map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
            </select>
            {busy ? (
              <button className="btn" onClick={stop}>
                Stop refresh
              </button>
            ) : (
              <button
                className="btn primary"
                disabled={!ready || !queries.length}
                onClick={() => reviewRefresh(queries.map((q) => q.id))}
              >
                Review refresh
              </button>
            )}
          </>
        )}
        <button className="btn" disabled={busy} onClick={() => discard(onClose)}>
          Back to SQL
        </button>
      </div>
      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      {unsupported ? (
        <pre>{unsupported}</pre>
      ) : (
        <>
          <fieldset disabled={busy}>
            <div className="book-tools">
              <input
                className="input"
                aria-label="Workbook title"
                value={book.title}
                onChange={(e) => setBook({ ...book, title: e.target.value })}
              />
              <label>
                Logical source{" "}
                <input
                  className="input"
                  value={book.source}
                  onChange={(e) => setBook({ ...book, source: e.target.value })}
                />
              </label>
              <span className="muted">
                {file?.path ?? "Unsaved"} {dirty ? " · Modified" : ""}
              </span>
            </div>
            <p className="muted">
              {profile} · {identity.user} · {identity.workspaceId || "Workspace not verified"} · One SELECT per query.
              Use :name for values or IDENTIFIER(:choice) for approved names. Opening a file runs nothing.
            </p>
            {book.parameters.map((p, i) => (
              <div className="book-tools" key={i}>
                <input
                  className="input"
                  placeholder="Parameter name"
                  value={p.name}
                  onChange={(e) => parameter(i, { name: e.target.value })}
                />
                <select
                  className="input"
                  aria-label="Type"
                  value={p.kind}
                  onChange={(e) => parameter(i, { kind: e.target.value as Parameter["kind"] })}
                >
                  {["text", "number", "date", "choice"].map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </select>
                {p.kind === "choice" && (
                  <input
                    className="input"
                    placeholder="Allowed values, comma separated"
                    value={p.choices.join(",")}
                    onChange={(e) => parameter(i, { choices: e.target.value.split(",") })}
                  />
                )}
                {p.kind === "choice" ? (
                  <select
                    className="input"
                    aria-label="Choice"
                    value={inputs[i].value}
                    onChange={(e) => setValues({ ...values, [p.name]: e.target.value })}
                  >
                    <option value="">Choose…</option>
                    {p.choices.map((o, j) => (
                      <option key={j}>{o}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="input"
                    aria-label="Runtime value"
                    placeholder="Value (never saved)"
                    type={p.kind}
                    value={inputs[i].value}
                    onChange={(e) => setValues({ ...values, [p.name]: e.target.value })}
                  />
                )}
                <button
                  className="link"
                  onClick={() => setBook({ ...book, parameters: book.parameters.filter((_, j) => i !== j) })}
                >
                  Remove
                </button>
              </div>
            ))}
            <div className="book-tools">
              <button
                className="btn small"
                onClick={() =>
                  setBook({
                    ...book,
                    parameters: [
                      ...book.parameters,
                      { name: "p" + (book.parameters.length + 1), kind: "text", choices: [] },
                    ],
                  })
                }
              >
                + Parameter
              </button>
              {(["query", "chart", "pivot", "markdown"] as const).map((kind) => (
                <button
                  key={kind}
                  className="btn small"
                  onClick={() => add(section(kind, kind === "chart" || kind === "pivot" ? queries[0]?.id : ""))}
                >
                  + {kind}
                </button>
              ))}
              {enabled("A5") && (
                <button
                  className="btn small"
                  onClick={() =>
                    add(
                      section(
                        "markdown",
                        "",
                        "## Investigation\nQuestion and metric definition\n\nPeriod, population and units\n\nSource objects, joins and filters\n\nAssumptions and possible explanations",
                      ),
                    )
                  }
                >
                  + Investigation plan
                </button>
              )}
            </div>
            {enabled("A5") && (
              <p className="muted">
                Manual analysis only. The configured Genie integration cannot guarantee a tool-free planning session. No
                context is sent.
              </p>
            )}
          </fieldset>
          {book.sections.map((s, i) => {
            const visual = s.kind === "chart" || s.kind === "pivot";
            const q = visual ? queries.find((q) => q.id === s.source) : s.kind === "query" ? s : undefined;
            const snap = q && results[q.id];
            const cols = snap?.result.columns ?? [];
            const layout =
              layouts[s.id]?.schema === schemaKey(cols)
                ? layouts[s.id]
                : {
                    ...initialLayout(cols),
                    ...(visual && !s.visual
                      ? { view: s.kind === "chart" ? ("Chart" as const) : ("Pivot" as const) }
                      : {}),
                    ...(visual && s.visual && s.schema === schemaKey(cols)
                      ? { visual: s.visual, view: s.kind === "chart" ? ("Chart" as const) : ("Pivot" as const) }
                      : {}),
                  };
            const fail = q && failures[q.id];
            const stale = snap && q && (!!fail || snap.key !== queryKey(book, q, values, binding));
            return (
              <article key={s.id} className="card card-body">
                <fieldset disabled={busy}>
                  <div className="book-tools">
                    <b>
                      {i + 1} · {s.kind}
                    </b>
                    <input
                      className="input"
                      aria-label="Section name"
                      value={s.name}
                      onChange={(e) => edit(s.id, { name: e.target.value })}
                    />
                    {visual && (
                      <select
                        className="input"
                        aria-label="Source query"
                        value={s.source}
                        onChange={(e) => {
                          edit(s.id, { source: e.target.value, visual: undefined, schema: undefined });
                          setLayouts({});
                        }}
                      >
                        <option value="">Choose query…</option>
                        {queries.map((q) => (
                          <option value={q.id} key={q.id}>
                            {q.name} · {q.id.slice(0, 6)}
                          </option>
                        ))}
                      </select>
                    )}
                    {q && (
                      <button className="btn small" disabled={!ready} onClick={() => reviewRefresh([q.id])}>
                        {fail ? "Retry" : "Review refresh"}
                      </button>
                    )}
                    <button className="btn small" aria-label="Move up" disabled={!i} onClick={() => move(i, -1)}>
                      ↑
                    </button>
                    <button
                      className="btn small"
                      aria-label="Move down"
                      disabled={i === book.sections.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      ↓
                    </button>
                    <button
                      className="btn small"
                      onClick={() => add({ ...s, id: crypto.randomUUID(), name: s.name + " copy" })}
                    >
                      Duplicate
                    </button>
                    <button
                      className="link"
                      onClick={() => {
                        const remove = () =>
                          setBook({
                            ...book,
                            sections: book.sections
                              .filter((x) => x.id !== s.id)
                              .map((x) => (x.source === s.id ? { ...x, source: "" } : x)),
                          });
                        if (book.sections.some((x) => x.source === s.id))
                          setReview({ kind: "discard", action: remove });
                        else remove();
                      }}
                    >
                      Remove
                    </button>
                  </div>
                  {!visual && (
                    <textarea
                      className="input mono"
                      rows={4}
                      aria-label={s.kind}
                      value={s.text}
                      onChange={(e) => edit(s.id, { text: e.target.value })}
                    />
                  )}
                  {s.kind === "markdown" && <Markdown text={s.text} />}
                </fieldset>
                {q && (
                  <p role="status">
                    {q.name} · {q.id.slice(0, 6)} ·{" "}
                    {pending.includes(q.id) ? "Refreshing…" : fail || (!snap ? "No result yet." : "")}
                    {stale && <strong className="badge warn">Previous result · stale</strong>}
                    {snap && (
                      <>
                        {" "}
                        {new Date(snap.at).toLocaleString()}{" "}
                        {snap.prior && " · Previous " + new Date(snap.prior).toLocaleString()}
                      </>
                    )}
                  </p>
                )}
                {visual && !q && <p>Choose a query for this section.</p>}
                {visual && snap && s.schema && s.schema !== schemaKey(cols) && (
                  <p role="alert">Source columns changed. Rebind the visual.</p>
                )}
                {snap && cols.length > 0 && (
                  <>
                    <div className="book-result">
                      <ExploreResult
                        reviewExport
                        key={snap.at}
                        result={snap.result}
                        layout={layout}
                        startedAt={snap.at}
                        origin={snap.origin + (stale ? " · STALE" : "")}
                        name={s.name}
                        statement={q!.text}
                        onChange={(l) => {
                          setLayouts({ ...layouts, [s.id]: l });
                          if (visual && l.view !== "Grid")
                            edit(s.id, {
                              visual: l.visual,
                              schema: l.schema,
                              kind: l.view === "Pivot" ? "pivot" : l.view === "Chart" ? "chart" : s.kind,
                            });
                        }}
                      />
                    </div>
                    {enabled("A5") && <Finding result={snap.result} stale={!!stale} />}
                  </>
                )}
              </article>
            );
          })}
        </>
      )}
      {review && (
        <ConfirmDialog
          title={
            review.kind === "save"
              ? "Review the saved definition"
              : review.kind === "refresh"
                ? "Run reviewed SELECT statements?"
                : "Discard changes or break linked views?"
          }
          confirmLabel={
            review.kind === "save" ? "Save definition" : review.kind === "refresh" ? "Run on warehouse" : "Continue"
          }
          onClose={() => setReview(undefined)}
          onConfirm={() => {
            setReview(undefined);
            if (review.kind === "save") save(review.file);
            else if (review.kind === "refresh") refresh(review.ids);
            else review.action();
          }}
        >
          {review.kind === "save" ? (
            <>
              <p>Review SQL, notes and allowed choices for sensitive content. Runtime values and rows are excluded.</p>
              <pre className="confirm-sql">{review.file.content}</pre>
            </>
          ) : review.kind === "refresh" ? (
            <>
              <p>
                {profile} · {identity.workspaceId} · {identity.user} · {selected?.name} · Billable compute
              </p>
              {inputs.map((p, i) => (
                <p key={i}>
                  {p.name} ({p.kind}) · {/token|secret|key|password|credential/i.test(p.name) ? "••••" : p.value}
                </p>
              ))}
              {queries
                .filter((q) => review.ids.includes(q.id))
                .map((q) => (
                  <pre key={q.id} className="confirm-sql">
                    {q.text}
                  </pre>
                ))}
            </>
          ) : (
            <p>Unsaved edits or links to the removed query will be lost.</p>
          )}
        </ConfirmDialog>
      )}
    </section>
  );
}

function Finding({ result, stale }: { result: Result; stale: boolean }) {
  const [col, choose] = useState(-1);
  const rows = result.rows ?? [];
  if (rows.length < 2) return null;
  const a = rows[0]?.[col],
    b = rows[1]?.[col];
  const valid = a != null && b != null && a !== "" && b !== "" && Number.isFinite(+a) && Number.isFinite(+b);
  const pct = valid ? change(Number(a), Number(b)) : undefined;
  return (
    <details>
      <summary>Compare the first two returned rows</summary>
      <p>Order the prior period first in SQL. This comparison uses the original result order, before local filters.</p>
      <select className="input" value={col} onChange={(e) => choose(+e.target.value)}>
        <option value={-1}>Choose measure</option>
        {result.columns?.map(
          (c, i) =>
            numeric(c) && (
              <option key={i} value={i}>
                {c.name} (#{i + 1})
              </option>
            ),
        )}
      </select>
      {valid && (
        <p>
          Row 1 ({a}) → row 2 ({b}) ·{" "}
          {pct == null
            ? "Change undefined (zero baseline)"
            : Math.abs(pct).toFixed(2) + "% " + (pct < 0 ? "decrease" : pct > 0 ? "increase" : "change")}
          {result.truncated ? " · Truncated" : ""}
          {stale ? " · Stale" : ""} · Returned rows only
        </p>
      )}
    </details>
  );
}
