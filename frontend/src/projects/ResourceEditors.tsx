import { useEffect, useMemo, useState } from "react";
import type {
  JobResource,
  JobTask,
  PipelineLibrary,
  PipelineResource,
} from "../../bindings/dbx-desktop/internal/projects/models";
import { computeTaskLayers } from "./model";

export function JobResourceEditor(props: {
  job: JobResource;
  availablePipelines: PipelineResource[];
  stageLabel: string;
  canRun: boolean;
  onSave: (next: JobResource) => Promise<void>;
  onRun: (jobKey: string) => void;
}) {
  const [draft, setDraft] = useState<JobResource>(props.job);
  const [showYaml, setShowYaml] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    setDraft(props.job);
    setStatus("");
  }, [props.job.key, props.job.filePath, props.job.rawYaml]);

  const layers = useMemo(() => computeTaskLayers(draft.tasks ?? []), [draft.tasks]);

  const updateTask = (idx: number, patch: Partial<JobTask>) => {
    const next = [...(draft.tasks ?? [])];
    next[idx] = { ...next[idx], ...patch };
    setDraft({ ...draft, tasks: next });
  };

  const addTask = () => {
    const tasks = [...(draft.tasks ?? [])];
    const n = tasks.length + 1;
    tasks.push({
      taskKey: `task_${n}`,
      kind: "notebook",
      path: "../src/notebooks/explore.py",
      environmentKey: "default",
      dependsOn: tasks.length > 0 ? [tasks[tasks.length - 1].taskKey] : [],
      parameters: {},
    });
    setDraft({ ...draft, tasks });
  };

  const removeTask = (idx: number) => {
    const tasks = (draft.tasks ?? []).filter((_, i) => i !== idx);
    setDraft({ ...draft, tasks });
  };

  const save = async () => {
    setSaving(true);
    setStatus("");
    try {
      await props.onSave(draft);
      setStatus("Saved to " + draft.filePath);
    } catch (e) {
      setStatus(String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="proj-editor-main">
      <div className="proj-editor-head">
        <div className="proj-header-left">
          <span className="proj-kind-pill kind-job">JOB</span>
          <strong>{draft.name || draft.key}</strong>
          <span className="muted mono" style={{ fontSize: 12 }}>
            {draft.filePath}
          </span>
        </div>
        <div className="proj-header-right">
          {status && <span className="muted" style={{ fontSize: 12 }}>{status}</span>}
          <button type="button" className="btn small" onClick={() => setShowYaml((v) => !v)}>
            {showYaml ? "Visual editor" : "View YAML"}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={!props.canRun}
            title={props.canRun ? `Run job on ${props.stageLabel}` : "Bind a writable workspace to run"}
            onClick={() => props.onRun(draft.key)}
          >
            ▶ Run on {props.stageLabel}
          </button>
          <button type="button" className="btn small primary" disabled={saving} onClick={save}>
            {saving ? "Saving…" : "Save Job"}
          </button>
        </div>
      </div>

      {showYaml ? (
        <pre className="proj-code-area" style={{ margin: 0, overflow: "auto" }}>
          {draft.rawYaml || "# Save to generate DABs YAML"}
        </pre>
      ) : (
        <div className="proj-res-form">
          <div className="proj-card">
            <h3 style={{ fontSize: 14 }}>Lakeflow Job Settings</h3>
            <div className="proj-grid-2">
              <div className="proj-field">
                <label>Resource Key</label>
                <input
                  value={draft.key}
                  onChange={(e) => setDraft({ ...draft, key: e.target.value })}
                  placeholder="daily_etl_job"
                />
              </div>
              <div className="proj-field">
                <label>Display Name</label>
                <input
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder="[${bundle.target}] Daily ETL"
                />
              </div>
              <div className="proj-field">
                <label>Schedule (Quartz Cron)</label>
                <input
                  value={draft.scheduleCron ?? ""}
                  onChange={(e) => setDraft({ ...draft, scheduleCron: e.target.value })}
                  placeholder="0 0 6 * * ? (optional)"
                />
              </div>
              <div className="proj-field">
                <label>Timezone & Pause Status</label>
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    style={{ flex: 1 }}
                    value={draft.scheduleTimezone ?? "UTC"}
                    onChange={(e) => setDraft({ ...draft, scheduleTimezone: e.target.value })}
                    placeholder="UTC"
                  />
                  <select
                    value={draft.pauseStatus || "PAUSED"}
                    onChange={(e) => setDraft({ ...draft, pauseStatus: e.target.value })}
                  >
                    <option value="PAUSED">PAUSED</option>
                    <option value="UNPAUSED">UNPAUSED</option>
                  </select>
                </div>
              </div>
            </div>
            <div className="proj-field">
              <label>Description</label>
              <input
                value={draft.description ?? ""}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                placeholder="What this Lakeflow Job orchestrates"
              />
            </div>
          </div>

          {layers.length > 0 && (
            <div className="proj-card">
              <h3 style={{ fontSize: 14 }}>Task DAG Preview</h3>
              <div className="proj-dag">
                {layers.map((layer, li) => (
                  <div key={li} className="proj-dag-col">
                    <div className="muted" style={{ fontSize: 11 }}>
                      Step {li + 1}
                    </div>
                    {layer.map((t) => (
                      <div key={t.taskKey} className="proj-dag-node">
                        <div className="proj-dag-node-title">{t.taskKey}</div>
                        <div className="muted">
                          {t.kind.toUpperCase()} · {t.path || t.pipelineKey || "(unset)"}
                        </div>
                        {(t.dependsOn?.length ?? 0) > 0 && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            after: {t.dependsOn?.join(", ")}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="proj-card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ fontSize: 14 }}>Tasks ({draft.tasks?.length ?? 0})</h3>
              <button type="button" className="btn small" onClick={addTask}>
                ＋ Add task
              </button>
            </div>
            {(draft.tasks ?? []).map((t, idx) => (
              <div key={idx} className="proj-task-row">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong>Task #{idx + 1}</strong>
                  <button type="button" className="btn small" onClick={() => removeTask(idx)}>
                    Remove
                  </button>
                </div>
                <div className="proj-grid-2">
                  <div className="proj-field">
                    <label>Task Key</label>
                    <input
                      value={t.taskKey}
                      onChange={(e) => updateTask(idx, { taskKey: e.target.value })}
                    />
                  </div>
                  <div className="proj-field">
                    <label>Task Type</label>
                    <select
                      value={t.kind}
                      onChange={(e) => updateTask(idx, { kind: e.target.value })}
                    >
                      <option value="notebook">Notebook task</option>
                      <option value="sql">SQL file task</option>
                      <option value="python">Python script task</option>
                      <option value="pipeline">Lakeflow Pipeline task</option>
                    </select>
                  </div>
                  {t.kind === "pipeline" ? (
                    <div className="proj-field">
                      <label>Pipeline Key / ID</label>
                      <input
                        list="proj-pipeline-keys"
                        value={t.pipelineKey ?? ""}
                        onChange={(e) => updateTask(idx, { pipelineKey: e.target.value })}
                        placeholder="etl_pipeline"
                      />
                      <datalist id="proj-pipeline-keys">
                        {props.availablePipelines.map((p) => (
                          <option key={p.key} value={p.key} />
                        ))}
                      </datalist>
                    </div>
                  ) : (
                    <div className="proj-field">
                      <label>Relative Source Path</label>
                      <input
                        value={t.path ?? ""}
                        onChange={(e) => updateTask(idx, { path: e.target.value })}
                        placeholder="../src/notebooks/explore.py"
                      />
                    </div>
                  )}
                  {t.kind === "sql" ? (
                    <div className="proj-field">
                      <label>Warehouse ID</label>
                      <input
                        value={t.warehouseId ?? "${var.warehouse_id}"}
                        onChange={(e) => updateTask(idx, { warehouseId: e.target.value })}
                      />
                    </div>
                  ) : t.kind !== "pipeline" ? (
                    <div className="proj-field">
                      <label>Compute (Serverless Env Key or Cluster ID)</label>
                      <input
                        value={t.existingClusterId || t.environmentKey || "default"}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v.includes("-") && v.length > 10) {
                            updateTask(idx, { existingClusterId: v, environmentKey: "" });
                          } else {
                            updateTask(idx, { environmentKey: v, existingClusterId: "" });
                          }
                        }}
                        placeholder="default (serverless) or cluster-id"
                      />
                    </div>
                  ) : null}
                  <div className="proj-field">
                    <label>Depends On (comma-separated task keys)</label>
                    <input
                      value={(t.dependsOn ?? []).join(", ")}
                      onChange={(e) =>
                        updateTask(idx, {
                          dependsOn: e.target.value
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean),
                        })
                      }
                      placeholder="ingest_task"
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function PipelineResourceEditor(props: {
  pipeline: PipelineResource;
  stageLabel: string;
  canRun: boolean;
  onSave: (next: PipelineResource) => Promise<void>;
  onRun: (pipelineKey: string) => void;
}) {
  const [draft, setDraft] = useState<PipelineResource>(props.pipeline);
  const [showYaml, setShowYaml] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    setDraft(props.pipeline);
    setStatus("");
  }, [props.pipeline.key, props.pipeline.filePath, props.pipeline.rawYaml]);

  const updateLib = (idx: number, patch: Partial<PipelineLibrary>) => {
    const next = [...(draft.libraries ?? [])];
    next[idx] = { ...next[idx], ...patch };
    setDraft({ ...draft, libraries: next });
  };

  const addLib = () => {
    setDraft({
      ...draft,
      libraries: [...(draft.libraries ?? []), { kind: "file", path: "../src/sql/pipeline_transform.sql" }],
    });
  };

  const removeLib = (idx: number) => {
    setDraft({ ...draft, libraries: (draft.libraries ?? []).filter((_, i) => i !== idx) });
  };

  const save = async () => {
    setSaving(true);
    setStatus("");
    try {
      await props.onSave(draft);
      setStatus("Saved to " + draft.filePath);
    } catch (e) {
      setStatus(String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="proj-editor-main">
      <div className="proj-editor-head">
        <div className="proj-header-left">
          <span className="proj-kind-pill kind-pipeline">PIPE</span>
          <strong>{draft.name || draft.key}</strong>
          <span className="muted mono" style={{ fontSize: 12 }}>
            {draft.filePath}
          </span>
        </div>
        <div className="proj-header-right">
          {status && <span className="muted" style={{ fontSize: 12 }}>{status}</span>}
          <button type="button" className="btn small" onClick={() => setShowYaml((v) => !v)}>
            {showYaml ? "Visual editor" : "View YAML"}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={!props.canRun}
            onClick={() => props.onRun(draft.key)}
          >
            ▶ Run on {props.stageLabel}
          </button>
          <button type="button" className="btn small primary" disabled={saving} onClick={save}>
            {saving ? "Saving…" : "Save Pipeline"}
          </button>
        </div>
      </div>

      {showYaml ? (
        <pre className="proj-code-area" style={{ margin: 0, overflow: "auto" }}>
          {draft.rawYaml || "# Save to generate DABs YAML"}
        </pre>
      ) : (
        <div className="proj-res-form">
          <div className="proj-card">
            <h3 style={{ fontSize: 14 }}>Lakeflow Declarative Pipeline Settings</h3>
            <div className="proj-grid-2">
              <div className="proj-field">
                <label>Resource Key</label>
                <input
                  value={draft.key}
                  onChange={(e) => setDraft({ ...draft, key: e.target.value })}
                />
              </div>
              <div className="proj-field">
                <label>Pipeline Name</label>
                <input
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
              <div className="proj-field">
                <label>Unity Catalog</label>
                <input
                  value={draft.catalog ?? "${var.catalog}"}
                  onChange={(e) => setDraft({ ...draft, catalog: e.target.value })}
                />
              </div>
              <div className="proj-field">
                <label>Target Schema</label>
                <input
                  value={draft.schema ?? "${var.schema}"}
                  onChange={(e) => setDraft({ ...draft, schema: e.target.value })}
                />
              </div>
              <div className="proj-field">
                <label>Channel</label>
                <select
                  value={draft.channel || "CURRENT"}
                  onChange={(e) => setDraft({ ...draft, channel: e.target.value })}
                >
                  <option value="CURRENT">CURRENT</option>
                  <option value="PREVIEW">PREVIEW</option>
                </select>
              </div>
              <div className="proj-field">
                <label>Execution Mode</label>
                <div style={{ display: "flex", gap: 14, paddingTop: 6 }}>
                  <label style={{ display: "flex", gap: 6, alignItems: "center", fontWeight: 400 }}>
                    <input
                      type="checkbox"
                      checked={draft.serverless}
                      onChange={(e) => setDraft({ ...draft, serverless: e.target.checked })}
                    />
                    Serverless
                  </label>
                  <label style={{ display: "flex", gap: 6, alignItems: "center", fontWeight: 400 }}>
                    <input
                      type="checkbox"
                      checked={!!draft.continuous}
                      onChange={(e) => setDraft({ ...draft, continuous: e.target.checked })}
                    />
                    Continuous
                  </label>
                  <label style={{ display: "flex", gap: 6, alignItems: "center", fontWeight: 400 }}>
                    <input
                      type="checkbox"
                      checked={!!draft.development}
                      onChange={(e) => setDraft({ ...draft, development: e.target.checked })}
                    />
                    Development
                  </label>
                </div>
              </div>
            </div>
          </div>

          <div className="proj-card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ fontSize: 14 }}>Source Libraries ({draft.libraries?.length ?? 0})</h3>
              <button type="button" className="btn small" onClick={addLib}>
                ＋ Add source
              </button>
            </div>
            {(draft.libraries ?? []).map((lib, idx) => (
              <div key={idx} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <select
                  style={{ width: 120, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--surface-2)" }}
                  value={lib.kind}
                  onChange={(e) => updateLib(idx, { kind: e.target.value })}
                >
                  <option value="file">SQL / Py File</option>
                  <option value="notebook">Notebook</option>
                  <option value="glob">Glob Pattern</option>
                </select>
                <input
                  style={{ flex: 1, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--surface-2)" }}
                  value={lib.path}
                  onChange={(e) => updateLib(idx, { path: e.target.value })}
                  placeholder="../src/sql/pipeline_transform.sql"
                />
                <button type="button" className="btn small" onClick={() => removeLib(idx)}>
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
