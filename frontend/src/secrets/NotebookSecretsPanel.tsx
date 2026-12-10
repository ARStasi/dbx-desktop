import { useCallback, useEffect, useMemo, useState } from "react";
import { SecretService, SQLService, type SecretSummary } from "../../bindings/dbx-desktop";
import type { VisibilityPrefs } from "../../bindings/dbx-desktop/internal/settings/models";
import { errorText } from "../lib";
import { filterCatalogsByVisibility } from "../workspaces/model";
import { pythonDbutilsSnippet, secretExpiryState } from "./model";
import { CreateSecretDialog, ShareSecretDialog } from "./SecretDialogs";

export function NotebookSecretsPanel(props: {
  profile: string;
  authEpoch?: number;
  readOnly?: boolean;
  visibility?: VisibilityPrefs | null;
  onInsertSnippet: (code: string) => void;
  onNotice?: (msg: string) => void;
}) {
  const [catalogs, setCatalogs] = useState<string[]>([]);
  const [schemas, setSchemas] = useState<string[]>([]);
  const [catalog, setCatalog] = useState("");
  const [schema, setSchema] = useState("");
  const [filter, setFilter] = useState("");
  const [items, setItems] = useState<SecretSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [shareTarget, setShareTarget] = useState<SecretSummary | null>(null);
  const [shareSchemaOpen, setShareSchemaOpen] = useState(false);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [st, cats] = await Promise.all([
          SecretService.State(props.profile).catch(() => null),
          SQLService.ListCatalogs(props.profile).catch(() => []),
        ]);
        if (!live) return;
        const filtered = filterCatalogsByVisibility(cats ?? [], st?.catalogPrefs?.visible, props.visibility);
        setCatalogs(filtered);
        const defCat = st?.defaultCatalog ?? "";
        const defSch = st?.defaultSchema ?? "";
        const pickCat =
          (defCat && filtered.includes(defCat) ? defCat : "") ||
          (filtered.includes("main") ? "main" : "") ||
          filtered.find((c) => c !== "system" && !c.startsWith("__")) ||
          filtered[0] ||
          "";
        setCatalog(pickCat);
        if (pickCat && pickCat === defCat && defSch) setSchema(defSch);
      } catch (e) {
        if (live) setError(errorText(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [props.profile, props.authEpoch, props.visibility]);

  useEffect(() => {
    if (!catalog) {
      setSchemas([]);
      setSchema("");
      return;
    }
    let live = true;
    SQLService.ListSchemas(props.profile, catalog)
      .then((list) => {
        if (!live) return;
        const clean = (list ?? []).filter((s) => s !== "information_schema");
        setSchemas(clean);
        setSchema((cur) => {
          if (cur && clean.includes(cur)) return cur;
          if (clean.includes("default")) return "default";
          return clean[0] ?? "";
        });
      })
      .catch((e) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [props.profile, catalog]);

  const loadSecrets = useCallback(async () => {
    if (!catalog || !schema) {
      setItems([]);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const list = (await SecretService.ListSecrets(props.profile, catalog, schema)) ?? [];
      setItems(list);
    } catch (e) {
      setItems([]);
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [props.profile, catalog, schema]);

  useEffect(() => {
    loadSecrets();
  }, [loadSecrets]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (s) => s.name.toLowerCase().includes(q) || s.comment.toLowerCase().includes(q),
    );
  }, [items, filter]);

  return (
    <div className="sec-panel">
      <div className="sec-panel-head">
        <div className="sec-panel-row">
          <select
            className="input select"
            style={{ flex: 1, minWidth: 0 }}
            aria-label="Secrets catalog"
            value={catalog}
            onChange={(e) => {
              setCatalog(e.target.value);
              setSchema("");
            }}
          >
            {catalogs.length === 0 && <option value="">Catalog…</option>}
            {catalogs.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select
            className="input select"
            style={{ flex: 1, minWidth: 0 }}
            aria-label="Secrets schema"
            value={schema}
            onChange={(e) => setSchema(e.target.value)}
          >
            {schemas.length === 0 && <option value="">Schema…</option>}
            {schemas.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>

        <div className="sec-panel-row">
          <input
            className="input"
            style={{ flex: 1, minWidth: 0 }}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter secrets…"
            aria-label="Filter secrets"
          />
          <button
            type="button"
            className="btn small"
            title="Refresh secrets"
            onClick={loadSecrets}
            disabled={loading || !schema}
          >
            ↻
          </button>
        </div>

        <div className="sec-panel-row">
          {!props.readOnly && (
            <button
              type="button"
              className="btn primary small"
              style={{ flex: 1 }}
              disabled={!catalog || !schema}
              onClick={() => setShowCreate(true)}
            >
              ＋ New & insert
            </button>
          )}
          {catalog && schema && (
            <button
              type="button"
              className="btn small"
              onClick={() => setShareSchemaOpen(true)}
              title="Share all secrets in this schema with a team group"
            >
              Share schema
            </button>
          )}
        </div>
      </div>

      <div className="sec-panel-list">
        {loading ? (
          <p className="muted" style={{ padding: "8px 4px", margin: 0, fontSize: 12.5 }}>
            Loading secrets…
          </p>
        ) : error ? (
          <p className="err" style={{ padding: "6px 4px", margin: 0, fontSize: 12 }}>
            {error}
          </p>
        ) : visible.length === 0 ? (
          <div style={{ padding: "12px 6px", fontSize: 12.5 }} className="muted">
            {items.length === 0
              ? `No Unity Catalog secrets in ${catalog && schema ? `${catalog}.${schema}` : "this schema"} yet.`
              : "No secrets match that filter."}
          </div>
        ) : (
          visible.map((s) => {
            const exp = secretExpiryState(s.expireTime);
            return (
              <div key={s.fullName} className="sec-item">
                <div className="sec-item-top">
                  <span className="sec-item-name mono" title={s.fullName}>
                    {s.name}
                  </span>
                  {exp === "expired" && <span className="sec-badge-expired">Expired</span>}
                  {exp === "soon" && <span className="sec-badge-soon">Soon</span>}
                </div>
                {s.comment && (
                  <div className="sec-item-meta" title={s.comment}>
                    {s.comment}
                  </div>
                )}
                <div className="sec-item-actions">
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => props.onInsertSnippet(pythonDbutilsSnippet(s.catalog, s.schema, s.name))}
                    title="Insert dbutils.secrets.get(...) into the active cell or script"
                  >
                    Insert
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => setShareTarget(s)}
                    title="Share this secret via Unity Catalog permissions"
                  >
                    Share
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {showCreate && (
        <CreateSecretDialog
          profile={props.profile}
          initialCatalog={catalog}
          initialSchema={schema}
          visibility={props.visibility}
          title="Add Unity Catalog secret & insert"
          submitLabel="Create & insert"
          onClose={() => setShowCreate(false)}
          onCreated={(res) => {
            setShowCreate(false);
            if (res.secret.catalog !== catalog) setCatalog(res.secret.catalog);
            if (res.secret.schema !== schema) setSchema(res.secret.schema);
            props.onInsertSnippet(pythonDbutilsSnippet(res.secret.catalog, res.secret.schema, res.secret.name));
            const warn = res.shareWarnings?.length ? ` (${res.shareWarnings[0]})` : "";
            props.onNotice?.(
              `Created ${res.secret.fullName}${res.shareApplied ? " & shared" : ""} and inserted dbutils.secrets.get(...) into notebook.${warn}`,
            );
            loadSecrets();
          }}
        />
      )}

      {shareTarget && (
        <ShareSecretDialog
          profile={props.profile}
          catalog={shareTarget.catalog}
          schema={shareTarget.schema}
          secretName={shareTarget.name}
          readOnly={props.readOnly}
          onClose={() => setShareTarget(null)}
        />
      )}

      {shareSchemaOpen && catalog && schema && (
        <ShareSecretDialog
          profile={props.profile}
          catalog={catalog}
          schema={schema}
          readOnly={props.readOnly}
          onClose={() => setShareSchemaOpen(false)}
        />
      )}
    </div>
  );
}
