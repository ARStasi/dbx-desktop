import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  SecretService,
  type LocalSecretSnippets,
  type ProjectSecretStatus,
} from "../../bindings/dbx-desktop";
import type { ManifestEntry } from "../../bindings/dbx-desktop/internal/secrets/models";
import { Modal } from "../dialogs";
import { errorText } from "../lib";
import { pythonDbutilsSnippet, sqlGrantSnippet, suggestedEnvVarName } from "./model";
import { CreateSecretDialog, ShareSecretDialog } from "./SecretDialogs";

export function ProjectSecretsPanel(props: {
  projectPath: string;
  stageLabel: string;
  profile: string;
  stageVars: Record<string, string>;
  readOnly?: boolean;
  canInsert?: boolean;
  onInsertSnippet?: (code: string) => void;
  onNotice?: (msg: string) => void;
}) {
  const [statuses, setStatuses] = useState<ProjectSecretStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const [addOpen, setAddOpen] = useState(false);
  const [addEnvVar, setAddEnvVar] = useState("");
  const [addCatalog, setAddCatalog] = useState("${var.catalog}");
  const [addSchema, setAddSchema] = useState("${var.schema}");
  const [addName, setAddName] = useState("");
  const [addDesc, setAddDesc] = useState("");
  const [addRequired, setAddRequired] = useState(true);
  const [savingManifest, setSavingManifest] = useState(false);

  const [createTarget, setCreateTarget] = useState<{
    catalog: string;
    schema: string;
    name: string;
    comment?: string;
    addToManifest?: boolean;
  } | null>(null);
  const [shareTarget, setShareTarget] = useState<{ catalog: string; schema: string; name: string } | null>(null);
  const [localSnippets, setLocalSnippets] = useState<LocalSecretSnippets | null>(null);
  const [snippetTab, setSnippetTab] = useState<"python" | "bash" | "powershell">("python");
  const [copiedKey, setCopiedKey] = useState("");

  const varsKey = useMemo(() => JSON.stringify(props.stageVars), [props.stageVars]);

  const loadStatuses = useCallback(async () => {
    if (!props.projectPath) return;
    setLoading(true);
    setError("");
    try {
      const list = (await SecretService.CheckProjectSecrets(props.profile, props.projectPath, props.stageVars)) ?? [];
      setStatuses(list);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.profile, props.projectPath, varsKey]);

  useEffect(() => {
    loadStatuses();
  }, [loadStatuses]);

  const currentManifestEntries = useMemo<ManifestEntry[]>(
    () =>
      statuses.map((st) => ({
        envVar: st.entry.envVar,
        catalog: st.entry.catalog,
        schema: st.entry.schema,
        name: st.entry.name,
        description: st.entry.description,
        required: st.entry.required,
      })),
    [statuses],
  );

  const onAddManifestEntry = async (e: FormEvent) => {
    e.preventDefault();
    const cleanName = addName.trim();
    if (!cleanName || !addCatalog.trim() || !addSchema.trim()) {
      setError("Catalog, schema, and secret name are required.");
      return;
    }
    setSavingManifest(true);
    setError("");
    try {
      const next: ManifestEntry[] = [
        ...currentManifestEntries,
        {
          envVar: addEnvVar.trim() || suggestedEnvVarName(cleanName),
          catalog: addCatalog.trim(),
          schema: addSchema.trim(),
          name: cleanName,
          description: addDesc.trim(),
          required: addRequired,
        },
      ];
      await SecretService.SaveProjectSecrets(props.projectPath, next, props.stageVars);
      setAddOpen(false);
      setAddEnvVar("");
      setAddName("");
      setAddDesc("");
      props.onNotice?.("Saved secret reference to .dbx-desktop/secrets.json (safe to commit to Git).");
      await loadStatuses();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSavingManifest(false);
    }
  };

  const onRemoveEntry = async (envVar: string) => {
    try {
      const next = currentManifestEntries.filter((e) => e.envVar !== envVar);
      await SecretService.SaveProjectSecrets(props.projectPath, next, props.stageVars);
      await loadStatuses();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const openLocalSnippets = async () => {
    try {
      const snips = await SecretService.LocalCodeSnippets(props.profile, props.projectPath, props.stageVars);
      setLocalSnippets(snips);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const copyText = async (key: string, text: string, msg?: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (msg) props.onNotice?.(msg);
      setTimeout(() => setCopiedKey((k) => (k === key ? "" : k)), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="proj-side-toolbar">
        <span className="muted" style={{ fontSize: 11, fontWeight: 600 }}>
          UC SECRETS ({statuses.length})
        </span>
        <div style={{ display: "flex", gap: 4 }}>
          <button type="button" className="btn small" onClick={() => setAddOpen(true)} title="Declare a UC secret in .dbx-desktop/secrets.json">
            ＋ Ref
          </button>
          <button
            type="button"
            className="btn small"
            onClick={loadStatuses}
            disabled={loading}
            title="Re-check secret availability in active stage"
          >
            ↻
          </button>
        </div>
      </div>

      <p className="muted" style={{ margin: 0, fontSize: 11.5 }}>
        Committed in <span className="mono">.dbx-desktop/secrets.json</span> (references only, zero values). Teammates
        with corporate UC access run the same code with no <span className="mono">.env</span> sharing.
      </p>

      {statuses.length > 0 && (
        <button type="button" className="btn small" onClick={openLocalSnippets}>
          Use in local scripts / shell…
        </button>
      )}

      {error && <p className="err" style={{ margin: 0, fontSize: 12 }}>{error}</p>}

      {loading ? (
        <p className="muted" style={{ margin: 0, fontSize: 12 }}>Checking stage {props.stageLabel}…</p>
      ) : statuses.length === 0 ? (
        <div className="proj-ci-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <strong style={{ fontSize: 12.5 }}>No project secrets declared yet</strong>
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            Link Unity Catalog secrets here using <span className="mono">{"${var.catalog}.${var.schema}"}</span> so
            dev, test, and prod stages automatically resolve to the right UC secret.
          </p>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" className="btn primary small" onClick={() => setAddOpen(true)}>
              ＋ Add reference
            </button>
            {props.profile && !props.readOnly && (
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  setCreateTarget({
                    catalog: props.stageVars.catalog || "",
                    schema: props.stageVars.schema || "",
                    name: "",
                    addToManifest: true,
                  })
                }
              >
                New UC secret…
              </button>
            )}
          </div>
        </div>
      ) : (
        statuses.map((st) => {
          const e = st.entry;
          const badgeClass =
            st.status === "ready"
              ? "sec-badge-ok"
              : st.status === "missing" || st.status === "denied"
                ? "sec-badge-expired"
                : "sec-badge-soon";
          const statusLabel =
            st.status === "ready"
              ? "Ready"
              : st.status === "missing"
                ? "Missing"
                : st.status === "denied"
                  ? "No access"
                  : st.status === "unresolved"
                    ? "Unresolved"
                    : "Error";
          return (
            <div key={e.envVar} className="sec-item">
              <div className="sec-item-top">
                <strong className="sec-item-name mono" title={e.envVar}>
                  {e.envVar}
                </strong>
                <span className={badgeClass} title={st.detail}>
                  {statusLabel}
                </span>
              </div>
              <div className="sec-item-meta mono" title={e.resolvedFullName || `${e.catalog}.${e.schema}.${e.name}`}>
                {e.resolvedFullName || `${e.catalog}.${e.schema}.${e.name}`}
              </div>
              {e.description && <div className="sec-item-meta">{e.description}</div>}
              <div className="sec-item-actions" style={{ flexWrap: "wrap" }}>
                {props.canInsert && props.onInsertSnippet && e.resolvedCatalog && e.resolvedSchema && e.resolvedName && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() =>
                      props.onInsertSnippet?.(
                        pythonDbutilsSnippet(e.resolvedCatalog, e.resolvedSchema, e.resolvedName),
                      )
                    }
                  >
                    Insert
                  </button>
                )}
                {st.status === "ready" && props.profile && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() =>
                      setShareTarget({
                        catalog: e.resolvedCatalog,
                        schema: e.resolvedSchema,
                        name: e.resolvedName,
                      })
                    }
                  >
                    Share
                  </button>
                )}
                {st.status === "missing" && props.profile && !props.readOnly && (
                  <button
                    type="button"
                    className="btn primary small"
                    onClick={() =>
                      setCreateTarget({
                        catalog: e.resolvedCatalog,
                        schema: e.resolvedSchema,
                        name: e.resolvedName,
                        comment: e.description,
                      })
                    }
                  >
                    Create in UC
                  </button>
                )}
                {st.status === "denied" && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() =>
                      copyText(
                        `req:${e.envVar}`,
                        sqlGrantSnippet(
                          e.resolvedCatalog,
                          e.resolvedSchema,
                          e.resolvedName,
                          "<your-email-or-group>",
                          ["READ_SECRET"],
                          true,
                        ),
                        "Copied GRANT request SQL to share with the secret owner",
                      )
                    }
                  >
                    {copiedKey === `req:${e.envVar}` ? "Copied" : "Copy GRANT SQL"}
                  </button>
                )}
                <button
                  type="button"
                  className="btn small"
                  title="Remove from .dbx-desktop/secrets.json (does not delete the UC secret)"
                  onClick={() => onRemoveEntry(e.envVar)}
                >
                  ×
                </button>
              </div>
            </div>
          );
        })
      )}

      {addOpen && (
        <Modal title="Add project secret reference" onClose={() => setAddOpen(false)} locked={savingManifest}>
          <form className="dialog-body sec-dialog" onSubmit={onAddManifestEntry}>
            <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
              Adds a reference to <span className="mono">.dbx-desktop/secrets.json</span>. Use{" "}
              <span className="mono">{"${var.catalog}"}</span> and <span className="mono">{"${var.schema}"}</span> to
              map each deployment stage to its own environment secret.
            </p>
            <div className="sec-field-row">
              <label className="field">
                <span>Catalog (or template)</span>
                <input className="input" value={addCatalog} onChange={(e) => setAddCatalog(e.target.value)} />
              </label>
              <label className="field">
                <span>Schema (or template)</span>
                <input className="input" value={addSchema} onChange={(e) => setAddSchema(e.target.value)} />
              </label>
            </div>
            <div className="sec-field-row">
              <label className="field">
                <span>UC secret name</span>
                <input
                  className="input"
                  autoFocus
                  value={addName}
                  onChange={(e) => {
                    const next = e.target.value;
                    setAddName(next);
                    if (!addEnvVar || addEnvVar === suggestedEnvVarName(addName)) {
                      setAddEnvVar(suggestedEnvVarName(next));
                    }
                  }}
                  placeholder="e.g. openai_api_key"
                />
              </label>
              <label className="field">
                <span>Local env var name</span>
                <input
                  className="input"
                  value={addEnvVar}
                  onChange={(e) => setAddEnvVar(e.target.value)}
                  placeholder="OPENAI_API_KEY"
                />
              </label>
            </div>
            <label className="field">
              <span>Description (optional)</span>
              <input
                className="input"
                value={addDesc}
                onChange={(e) => setAddDesc(e.target.value)}
                placeholder="Shared key for team dev and CI runs"
              />
            </label>
            <label className="check" style={{ margin: 0 }}>
              <input type="checkbox" checked={addRequired} onChange={(e) => setAddRequired(e.target.checked)} />
              <span>Required for running this project</span>
            </label>
            <div className="dialog-actions">
              <button type="button" className="btn" onClick={() => setAddOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="btn primary" disabled={savingManifest}>
                {savingManifest ? "Saving…" : "Add reference"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {createTarget && props.profile && (
        <CreateSecretDialog
          profile={props.profile}
          initialCatalog={createTarget.catalog}
          initialSchema={createTarget.schema}
          initialName={createTarget.name}
          initialComment={createTarget.comment}
          onClose={() => setCreateTarget(null)}
          onCreated={async (res) => {
            const shouldAdd = !!createTarget.addToManifest;
            setCreateTarget(null);
            if (shouldAdd) {
              try {
                const next: ManifestEntry[] = [
                  ...currentManifestEntries,
                  {
                    envVar: suggestedEnvVarName(res.secret.name),
                    catalog: res.secret.catalog,
                    schema: res.secret.schema,
                    name: res.secret.name,
                    description: res.secret.comment,
                    required: true,
                  },
                ];
                await SecretService.SaveProjectSecrets(props.projectPath, next, props.stageVars);
              } catch {
                // ignore duplicate
              }
            }
            props.onNotice?.(`Created UC secret ${res.secret.fullName}.`);
            await loadStatuses();
          }}
        />
      )}

      {shareTarget && props.profile && (
        <ShareSecretDialog
          profile={props.profile}
          catalog={shareTarget.catalog}
          schema={shareTarget.schema}
          secretName={shareTarget.name}
          readOnly={props.readOnly}
          onClose={() => setShareTarget(null)}
        />
      )}

      {localSnippets && (
        <Modal title="Load project secrets in local code (no .env files)" onClose={() => setLocalSnippets(null)}>
          <div className="dialog-body sec-dialog-wide">
            <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
              Pulls this project&apos;s secrets directly from Unity Catalog into memory using each developer&apos;s own
              authenticated Databricks profile—no <span className="mono">.env</span> files passed over chat or written
              to disk.
            </p>
            <div className="sec-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                className="sec-tab"
                aria-selected={snippetTab === "python"}
                onClick={() => setSnippetTab("python")}
              >
                Python helper
              </button>
              <button
                type="button"
                role="tab"
                className="sec-tab"
                aria-selected={snippetTab === "bash"}
                onClick={() => setSnippetTab("bash")}
              >
                macOS / Linux shell
              </button>
              <button
                type="button"
                role="tab"
                className="sec-tab"
                aria-selected={snippetTab === "powershell"}
                onClick={() => setSnippetTab("powershell")}
              >
                Windows PowerShell
              </button>
            </div>
            <pre className="sec-code">
              {snippetTab === "python"
                ? localSnippets.python
                : snippetTab === "bash"
                  ? localSnippets.bash
                  : localSnippets.powerShell}
            </pre>
            <div className="dialog-actions">
              <button
                type="button"
                className="btn"
                onClick={() =>
                  copyText(
                    "local-snip",
                    snippetTab === "python"
                      ? localSnippets.python
                      : snippetTab === "bash"
                        ? localSnippets.bash
                        : localSnippets.powerShell,
                    "Copied local secrets loader snippet",
                  )
                }
              >
                {copiedKey === "local-snip" ? "Copied" : "Copy snippet"}
              </button>
              <button type="button" className="btn primary" onClick={() => setLocalSnippets(null)}>
                Done
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
