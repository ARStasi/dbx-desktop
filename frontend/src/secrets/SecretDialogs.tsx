import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  SecretService,
  SQLService,
  type CreateSecretResult,
  type PrincipalOption,
  type SecretPermissions,
  type SecretSummary,
  type ShareSecretResult,
} from "../../bindings/dbx-desktop";
import type { VisibilityPrefs } from "../../bindings/dbx-desktop/internal/settings/models";
import { Modal } from "../dialogs";
import { errorText } from "../lib";
import { filterCatalogsByVisibility } from "../workspaces/model";
import {
  dateInputToMs,
  groupGrantsByPrincipal,
  msToDateInput,
  SCHEMA_SHARE_PRESETS,
  SECRET_SHARE_PRESETS,
  sqlGrantSnippet,
} from "./model";
import "./secrets.css";

function PrincipalInput(props: {
  profile: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const [options, setOptions] = useState<PrincipalOption[]>([]);
  const [searchable, setSearchable] = useState(true);
  const [note, setNote] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    let live = true;
    const t = setTimeout(() => {
      SecretService.SearchPrincipals(props.profile, props.value)
        .then((res) => {
          if (!live || !res) return;
          setOptions(res.items ?? []);
          setSearchable(res.searchable);
          setNote(res.note ?? "");
        })
        .catch(() => {
          if (!live) return;
          setSearchable(false);
        });
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [props.profile, props.value, open]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <input
        className="input"
        value={props.value}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          props.onChange(e.target.value);
          setOpen(true);
        }}
        placeholder={props.placeholder ?? "Group name, user email, or service principal ID"}
        autoComplete="off"
      />
      {open && options.length > 0 && (
        <div className="sec-principal-suggestions" role="listbox" aria-label="Workspace principals">
          {options.slice(0, 12).map((opt) => (
            <button
              key={`${opt.kind}:${opt.name}`}
              type="button"
              className="sec-principal-opt"
              onClick={() => {
                props.onChange(opt.name);
                setOpen(false);
              }}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                <strong>{opt.displayName}</strong>
                {opt.displayName !== opt.name && <span className="muted"> · {opt.name}</span>}
              </span>
              <span className="sec-kind-tag">
                {opt.kind === "service_principal" ? "SP" : opt.kind === "group" ? "Group" : "User"}
              </span>
            </button>
          ))}
        </div>
      )}
      {!searchable && note && <p className="muted" style={{ margin: 0, fontSize: 12 }}>{note}</p>}
    </div>
  );
}

export function CreateSecretDialog(props: {
  profile: string;
  initialCatalog?: string;
  initialSchema?: string;
  initialName?: string;
  initialComment?: string;
  visibility?: VisibilityPrefs | null;
  submitLabel?: string;
  title?: string;
  onClose: () => void;
  onCreated: (res: CreateSecretResult) => void;
}) {
  const [catalogs, setCatalogs] = useState<string[]>([]);
  const [schemas, setSchemas] = useState<string[]>([]);
  const [catalog, setCatalog] = useState(props.initialCatalog ?? "");
  const [schema, setSchema] = useState(props.initialSchema ?? "");
  const [name, setName] = useState(props.initialName ?? "");
  const [value, setValue] = useState("");
  const [showValue, setShowValue] = useState(false);
  const [comment, setComment] = useState(props.initialComment ?? "");
  const [expireDate, setExpireDate] = useState("");

  const [shareOpen, setShareOpen] = useState(false);
  const [sharePrincipal, setSharePrincipal] = useState("");
  const [sharePreset, setSharePreset] = useState("read");
  const [includeParentUse, setIncludeParentUse] = useState(true);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    SQLService.ListCatalogs(props.profile)
      .then((list) => {
        if (!live) return;
        const filtered = filterCatalogsByVisibility(list ?? [], undefined, props.visibility);
        setCatalogs(filtered);
        setCatalog((cur) => {
          if (cur) return cur;
          if (filtered.includes("main")) return "main";
          return filtered.find((c) => c !== "system" && !c.startsWith("__")) ?? filtered[0] ?? "";
        });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [props.profile, props.visibility]);

  useEffect(() => {
    if (!catalog) {
      setSchemas([]);
      return;
    }
    let live = true;
    SQLService.ListSchemas(props.profile, catalog)
      .then((list) => {
        if (!live) return;
        const s = list ?? [];
        setSchemas(s);
        setSchema((cur) => {
          if (cur && s.includes(cur)) return cur;
          if (props.initialSchema && s.includes(props.initialSchema)) return props.initialSchema;
          if (s.includes("default")) return "default";
          return s.find((x) => x !== "information_schema") ?? s[0] ?? cur;
        });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [props.profile, catalog, props.initialSchema]);

  const activePreset = SECRET_SHARE_PRESETS.find((p) => p.id === sharePreset) ?? SECRET_SHARE_PRESETS[0];

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!catalog.trim() || !schema.trim() || !name.trim() || !value) {
      setError("Catalog, schema, secret name, and value are required.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await SecretService.CreateSecret(props.profile, {
        catalog: catalog.trim(),
        schema: schema.trim(),
        name: name.trim(),
        value,
        comment: comment.trim(),
        expireTime: dateInputToMs(expireDate),
        sharePrincipal: shareOpen ? sharePrincipal.trim() : "",
        sharePrivileges: shareOpen && sharePrincipal.trim() ? activePreset.privileges : [],
        includeParentUse: shareOpen && includeParentUse,
      });
      setValue("");
      props.onCreated(res);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={props.title ?? "New Unity Catalog secret"} onClose={props.onClose} locked={busy}>
      <form className="dialog-body sec-dialog" onSubmit={onSubmit}>
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
          Stored securely in Unity Catalog as <span className="mono">{catalog || "catalog"}.{schema || "schema"}.{name || "secret"}</span>.
          Values are never saved to disk by dbx-desktop.
        </p>

        <div className="sec-field-row">
          <label className="field">
            <span>Catalog</span>
            {catalogs.length > 0 ? (
              <select className="input select" value={catalog} onChange={(e) => setCatalog(e.target.value)}>
                {!catalogs.includes(catalog) && catalog && <option value={catalog}>{catalog}</option>}
                {catalogs.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            ) : (
              <input className="input" value={catalog} onChange={(e) => setCatalog(e.target.value)} placeholder="main" />
            )}
          </label>
          <label className="field">
            <span>Schema</span>
            {schemas.length > 0 ? (
              <select className="input select" value={schema} onChange={(e) => setSchema(e.target.value)}>
                {!schemas.includes(schema) && schema && <option value={schema}>{schema}</option>}
                {schemas.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            ) : (
              <input className="input" value={schema} onChange={(e) => setSchema(e.target.value)} placeholder="team_secrets" />
            )}
          </label>
        </div>

        <label className="field">
          <span>Secret name</span>
          <input
            className="input"
            autoFocus={!props.initialName}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. openai_api_key or stripe_token"
          />
        </label>

        <label className="field">
          <span>Secret value</span>
          <div className="sec-secret-input-wrap">
            <input
              className="input"
              type={showValue ? "text" : "password"}
              autoFocus={!!props.initialName}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Paste token, API key, or password (max 60 KiB)"
              autoComplete="off"
            />
            <button type="button" className="btn small" onClick={() => setShowValue((s) => !s)}>
              {showValue ? "Hide" : "Show"}
            </button>
          </div>
        </label>

        <div className="sec-field-row">
          <label className="field">
            <span>Description (optional)</span>
            <input
              className="input"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="What this credential is used for"
            />
          </label>
          <label className="field">
            <span>Expiration reminder (optional)</span>
            <input className="input" type="date" value={expireDate} onChange={(e) => setExpireDate(e.target.value)} />
          </label>
        </div>

        <div className="sec-share-box">
          <label className="check" style={{ margin: 0 }}>
            <input type="checkbox" checked={shareOpen} onChange={(e) => setShareOpen(e.target.checked)} />
            <span>Share immediately with a teammate or corporate group</span>
          </label>
          {shareOpen && (
            <>
              <PrincipalInput
                profile={props.profile}
                value={sharePrincipal}
                onChange={setSharePrincipal}
                placeholder="e.g. data-engineering, account users, or dev@company.com"
              />
              <div className="sec-field-row">
                <label className="field">
                  <span>Permission level</span>
                  <select className="input select" value={sharePreset} onChange={(e) => setSharePreset(e.target.value)}>
                    {SECRET_SHARE_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <div style={{ display: "flex", alignItems: "flex-end", paddingBottom: 6 }}>
                  <label className="check" style={{ margin: 0 }}>
                    <input
                      type="checkbox"
                      checked={includeParentUse}
                      onChange={(e) => setIncludeParentUse(e.target.checked)}
                    />
                    <span>Ensure USE CATALOG & USE SCHEMA</span>
                  </label>
                </div>
              </div>
              <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                {activePreset.description}
              </p>
            </>
          )}
        </div>

        {error && <p className="err">{error}</p>}

        <div className="dialog-actions">
          <button type="button" className="btn" onClick={props.onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? "Saving…" : props.submitLabel ?? "Create secret"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function EditSecretDialog(props: {
  profile: string;
  secret: SecretSummary;
  onClose: () => void;
  onUpdated: (updated: SecretSummary) => void;
}) {
  const [rotateValue, setRotateValue] = useState(false);
  const [value, setValue] = useState("");
  const [showValue, setShowValue] = useState(false);
  const [comment, setComment] = useState(props.secret.comment ?? "");
  const [expireDate, setExpireDate] = useState(msToDateInput(props.secret.expireTime));
  const [owner, setOwner] = useState(props.secret.owner ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const updateComment = comment.trim() !== (props.secret.comment ?? "").trim();
    const updateExpiry = expireDate !== msToDateInput(props.secret.expireTime);
    const updateOwner = owner.trim() !== (props.secret.owner ?? "").trim() && owner.trim() !== "";
    if (!rotateValue && !updateComment && !updateExpiry && !updateOwner) {
      props.onClose();
      return;
    }
    if (rotateValue && !value) {
      setError("Enter the new secret value to rotate.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const updated = await SecretService.UpdateSecret(props.profile, {
        fullName: props.secret.fullName,
        updateValue: rotateValue,
        value: rotateValue ? value : "",
        updateComment,
        comment: comment.trim(),
        updateOwner,
        owner: owner.trim(),
        updateExpiry,
        expireTime: dateInputToMs(expireDate),
      });
      setValue("");
      props.onUpdated(updated);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Edit ${props.secret.name}`} onClose={props.onClose} locked={busy}>
      <form className="dialog-body sec-dialog" onSubmit={onSubmit}>
        <p className="muted mono" style={{ margin: 0, fontSize: 12.5 }}>
          {props.secret.fullName}
        </p>

        <div className="sec-share-box">
          <label className="check" style={{ margin: 0 }}>
            <input type="checkbox" checked={rotateValue} onChange={(e) => setRotateValue(e.target.checked)} />
            <span>Rotate secret value</span>
          </label>
          {rotateValue && (
            <div className="sec-secret-input-wrap">
              <input
                className="input"
                type={showValue ? "text" : "password"}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder="New secret value"
                autoComplete="off"
                autoFocus
              />
              <button type="button" className="btn small" onClick={() => setShowValue((s) => !s)}>
                {showValue ? "Hide" : "Show"}
              </button>
            </div>
          )}
        </div>

        <label className="field">
          <span>Description</span>
          <input className="input" value={comment} onChange={(e) => setComment(e.target.value)} />
        </label>

        <div className="sec-field-row">
          <label className="field">
            <span>Expiration reminder</span>
            <input className="input" type="date" value={expireDate} onChange={(e) => setExpireDate(e.target.value)} />
          </label>
          <label className="field">
            <span>Owner</span>
            <input
              className="input"
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              placeholder="User email or group name"
            />
          </label>
        </div>

        {error && <p className="err">{error}</p>}

        <div className="dialog-actions">
          <button type="button" className="btn" onClick={props.onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? "Saving…" : "Save changes"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ShareSecretDialog(props: {
  profile: string;
  catalog: string;
  schema: string;
  /** Empty string shares at the schema level (all secrets in catalog.schema). */
  secretName?: string;
  readOnly?: boolean;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const isSchema = !props.secretName;
  const fullName = isSchema ? `${props.catalog}.${props.schema}` : `${props.catalog}.${props.schema}.${props.secretName}`;
  const presets = isSchema ? SCHEMA_SHARE_PRESETS : SECRET_SHARE_PRESETS;

  const [perms, setPerms] = useState<SecretPermissions | null>(null);
  const [loading, setLoading] = useState(true);
  const [principal, setPrincipal] = useState("");
  const [presetId, setPresetId] = useState(presets[0].id);
  const [includeParentUse, setIncludeParentUse] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ShareSecretResult | null>(null);
  const [copiedSql, setCopiedSql] = useState(false);

  const loadPerms = async () => {
    setLoading(true);
    try {
      const p = await SecretService.GetPermissions(props.profile, isSchema ? "schema" : "secret", fullName);
      setPerms(p);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPerms();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.profile, fullName]);

  const activePreset = presets.find((p) => p.id === presetId) ?? presets[0];

  const grouped = useMemo(
    () => groupGrantsByPrincipal(perms?.direct ?? [], perms?.effective ?? []),
    [perms],
  );

  const previewSql = useMemo(
    () =>
      sqlGrantSnippet(
        props.catalog,
        props.schema,
        props.secretName ?? "",
        principal,
        activePreset.privileges,
        includeParentUse,
      ),
    [props.catalog, props.schema, props.secretName, principal, activePreset, includeParentUse],
  );

  const onShare = async (e: FormEvent) => {
    e.preventDefault();
    if (!principal.trim()) {
      setError("Enter a teammate email, corporate group name, or service principal ID.");
      return;
    }
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const res = await SecretService.ShareWithPrincipal(props.profile, {
        catalog: props.catalog,
        schema: props.schema,
        name: props.secretName ?? "",
        principal: principal.trim(),
        privileges: activePreset.privileges,
        includeParentUse,
      });
      setResult(res);
      if (res.permissions) setPerms(res.permissions);
      setPrincipal("");
      props.onChanged?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const onRevoke = async (p: string, privs: string[]) => {
    setBusy(true);
    setError("");
    try {
      const next = await SecretService.UpdatePermissions(
        props.profile,
        isSchema ? "schema" : "secret",
        fullName,
        p,
        [],
        privs,
      );
      setPerms(next);
      props.onChanged?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const copySql = async () => {
    try {
      await navigator.clipboard.writeText(result?.grantSql || previewSql);
      setCopiedSql(true);
      setTimeout(() => setCopiedSql(false), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <Modal
      title={isSchema ? `Share schema secrets · ${fullName}` : `Share secret · ${props.secretName}`}
      onClose={props.onClose}
      locked={busy}
    >
      <div className="dialog-body sec-dialog-wide">
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
          {isSchema
            ? "Granting privileges on a schema automatically cascades to all current and future Unity Catalog secrets in this schema—ideal for corporate dev teams."
            : `Grant teammates or corporate groups Unity Catalog access to ${fullName}. They will read it seamlessly with their own Databricks login—no .env files needed.`}
        </p>

        {!props.readOnly && (
          <form className="sec-share-box" onSubmit={onShare}>
            <label className="field">
              <span>User, group, or service principal</span>
              <PrincipalInput profile={props.profile} value={principal} onChange={setPrincipal} />
            </label>
            <div className="sec-field-row">
              <label className="field">
                <span>Access level</span>
                <select className="input select" value={presetId} onChange={(e) => setPresetId(e.target.value)}>
                  {presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
              <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 8, paddingBottom: 2 }}>
                <label className="check" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    checked={includeParentUse}
                    onChange={(e) => setIncludeParentUse(e.target.checked)}
                  />
                  <span>Also grant USE</span>
                </label>
                <button type="submit" className="btn primary small" disabled={busy}>
                  {busy ? "Sharing…" : "Grant access"}
                </button>
              </div>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 12 }}>
              {activePreset.description}
            </p>
          </form>
        )}

        {result && (
          <div className={result.warnings?.length ? "sec-warn-box" : "banner"}>
            {result.applied?.map((a) => (
              <div key={a}>✓ {a}</div>
            ))}
            {result.warnings?.map((w) => (
              <div key={w}>⚠ {w}</div>
            ))}
          </div>
        )}

        {error && <p className="err">{error}</p>}

        <div className="sec-section">
          <div className="sec-section-head">
            <h4>Current Unity Catalog access</h4>
            <button type="button" className="btn small" onClick={loadPerms} disabled={loading}>
              Refresh
            </button>
          </div>
          {loading ? (
            <p className="muted" style={{ margin: 0 }}>Loading permissions…</p>
          ) : perms?.error ? (
            <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>{perms.error}</p>
          ) : grouped.length === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
              No explicit grants yet. Only the owner and metastore admins can access this {isSchema ? "schema" : "secret"}.
            </p>
          ) : (
            <div className="sec-grant-list">
              {grouped.map((g) => (
                <div key={g.principal} className="sec-grant-row">
                  <div>
                    <div className="sec-grant-principal">{g.principal}</div>
                    <div className="sec-grant-pills">
                      {g.direct.map((priv) => (
                        <span key={`d:${priv}`} className="sec-priv-pill">
                          {priv}
                        </span>
                      ))}
                      {g.inherited.map((inh) => (
                        <span
                          key={`i:${inh.privilege}:${inh.fromName}`}
                          className="sec-priv-pill inherited"
                          title={`Inherited from ${inh.fromType} ${inh.fromName}`}
                        >
                          {inh.privilege} ({inh.fromType.toLowerCase()})
                        </span>
                      ))}
                    </div>
                  </div>
                  {!props.readOnly && g.direct.length > 0 && (
                    <button
                      type="button"
                      className="btn small"
                      disabled={busy}
                      onClick={() => onRevoke(g.principal, g.direct)}
                      title={`Revoke direct grants (${g.direct.join(", ")}) from ${g.principal}`}
                    >
                      Revoke
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="sec-section">
          <div className="sec-section-head">
            <h4>GRANT SQL (for admins / PRs / Terraform)</h4>
            <button type="button" className="btn small" onClick={copySql}>
              {copiedSql ? "Copied" : "Copy SQL"}
            </button>
          </div>
          <pre className="sec-code">{result?.grantSql || previewSql}</pre>
        </div>

        <div className="dialog-actions">
          <button type="button" className="btn" onClick={props.onClose}>
            Done
          </button>
        </div>
      </div>
    </Modal>
  );
}
