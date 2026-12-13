import { useEffect, useRef, useState } from "react";
import {
  SQLService,
  VolumeService,
  WorkspaceService,
  type ImportReview,
  type Warehouse,
  type Workspace,
} from "../../bindings/dbx-desktop";
import type { Identity, Import, Location } from "../../bindings/dbx-desktop/internal/discovery/models";
import type { Result } from "../../bindings/dbx-desktop/internal/sqlexec/models";
import { errorText } from "../lib";
import { ResultsGrid } from "../sql/ResultsGrid";
import { effectiveSecurity } from "../workspaces/model";
import { normalizeVolumeInput } from "../volumes/paths";
import { fullName, root } from "./search";

interface Props {
  id: Identity;
  workspace: Workspace;
  path: string;
  close: () => void;
  open: (l: Location) => void;
}

export function ImportWizard({ id, workspace: ws, path, close, open }: Props) {
  const sec = effectiveSecurity(ws.meta);
  const strict = sec.isStrictOrProd || sec.confirmDestructive === "type-name";
  const [spec, setSpec] = useState<Import>({
    action: "inspect",
    path,
    fields: [],
    header: true,
    delimiter: ",",
    quote: '"',
    encoding: "UTF-8",
    warehouseId: ws.meta.execution?.defaultWarehouseId ?? "",
    destination: {
      ...root,
      catalog: ws.meta.execution?.defaultCatalog ?? "",
      schema: ws.meta.execution?.defaultSchema ?? "",
    },
  });
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [local, setLocal] = useState("");
  const [folder, setFolder] = useState(normalizeVolumeInput(ws.meta.defaultVolume ?? ""));
  const [uploaded, setUploaded] = useState("");
  const [typed, setTyped] = useState("");
  const [allowStart, setAllowStart] = useState(false);
  const [review, setReview] = useState<ImportReview>();
  const [sample, setSample] = useState<Result>();
  const [version, setVersion] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState("");
  const pending = useRef<{ cancel: () => unknown }>();
  const remote = folder.replace(/\/$/, "") + "/" + local.split(/[\\/]/).pop();
  const warehouse = warehouses.find((w) => w.id === spec.warehouseId);
  const allowWrite = !sec.readOnly && (!strict || typed === id.profile);

  useEffect(() => {
    let live = true;
    const call = SQLService.ListWarehouses(id.profile);
    call.then(
      (list) => {
        if (!live) return;
        setWarehouses(list ?? []);
        setSpec((s) => ({ ...s, warehouseId: list?.find((w) => w.id === s.warehouseId)?.id ?? list?.[0]?.id ?? "" }));
        if (!list?.length) setError("No warehouses available. Check your SQL access.");
      },
      (e) => {
        if (live) setError(errorText(e));
      },
    );
    return () => {
      live = false;
      call.cancel();
      pending.current?.cancel();
    };
  }, [id]);

  function patch(changes: Partial<Import>, reset = true) {
    setSpec((prev) => ({ ...prev, ...changes, ...(reset ? { action: "inspect", fields: [] } : {}) }));
    setReview(undefined);
    setError("");
    setTyped("");
    setOutcome("");
    setAllowStart(false);
    if (reset) {
      setSample(undefined);
      setVersion("");
    }
  }
  async function perform<T>(label: string, call: Promise<T> & { cancel: () => unknown }, done: (value: T) => void) {
    if (pending.current) {
      call.cancel();
      return;
    }
    pending.current = call;
    setBusy(label);
    setError("");
    try {
      const result = await call;
      if (pending.current === call) done(result);
    } catch (e) {
      if (pending.current === call) setError(errorText(e));
    } finally {
      if (pending.current === call) {
        setBusy("");
        pending.current = undefined;
      }
    }
  }
  function selectLocal() {
    perform("Selecting", VolumeService.PickLocalFiles(), (paths) => {
      if (!paths?.length) return;
      if (paths.length !== 1 || !/\.(csv|json|parquet)$/i.test(paths[0])) {
        setError("Choose one CSV, JSON or Parquet file.");
        return;
      }
      patch({ path: "" });
      setLocal(paths[0]);
    });
  }
  function upload() {
    if (pending.current) return;
    perform(
      "Uploading",
      WorkspaceService.UploadImport(id, local, remote, { confirmed: true, allowStart: false, typedProfile: typed }),
      () => {
        setUploaded(remote);
        setLocal("");
        patch({ path: remote });
      },
    );
  }
  function plan() {
    perform("Preparing review", WorkspaceService.ReviewImport(id, spec), (p) => {
      if (spec.action === "create" && p.sourceVersion !== version) {
        patch({});
        setError("Source changed. Inspect the file again.");
        return;
      }
      setReview(p);
      setTyped("");
      setAllowStart(false);
    });
  }
  function submit() {
    if (!review || pending.current) return;
    const creating = spec.action === "create";
    if (creating) setOutcome("unknown");
    perform(
      creating ? "Creating" : "Inspecting",
      WorkspaceService.SubmitImport(id, review, { confirmed: true, typedProfile: typed, allowStart }),
      (result) => {
        if (result.status !== "SUCCEEDED") {
          setError(result.error || result.status);
          if (!creating) setReview(undefined);
          else if (result.statementId && result.status === "FAILED") setOutcome("failed");
          return;
        }
        if (creating) {
          setOutcome("created");
          return;
        }
        setSample(result);
        setVersion(review.sourceVersion);
        patch(
          { action: "create", fields: (result.columns ?? []).map((c) => ({ source: c.name, name: c.name, type: "" })) },
          false,
        );
      },
    );
  }
  function verify() {
    if (review) perform("Verifying", WorkspaceService.VerifyImport(id, spec.destination, review.ticket), setOutcome);
  }
  function cancel() {
    pending.current?.cancel();
    pending.current = undefined;
    if (busy === "Uploading") setError("Upload cancellation requested. Check " + remote + " before retrying.");
    else if (busy === "Creating") setError("Cancellation requested. Verify the destination before retrying.");
    else {
      if (busy === "Inspecting") setReview(undefined);
      setError("Cancelled.");
    }
    setBusy("");
  }
  const confirm = strict && (
    <label>
      Type <strong>{id.profile}</strong> to confirm
      <input className="input" value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
    </label>
  );
  return (
    <div className="page data-page">
      <div className="page-head">
        <div>
          <h1>Import a managed table</h1>
          <p className="muted">
            {id.profile} · {id.workspaceId} · {id.user}
          </p>
        </div>
        <button className="btn" disabled={!!busy} onClick={close}>
          Back to Data Explorer
        </button>
      </div>
      <p className="muted">
        1 · {uploaded ? "Uploaded" : "Source"}　 2 · {sample ? "Inspected" : "Inspect"}　 3 · Create　 4 · Verify
      </p>
      {uploaded && (
        <p role="status">
          Upload retained · <code>{uploaded}</code>. No automatic file deletion.
        </p>
      )}
      <fieldset className="card data-form data-import" disabled={!!busy || !!outcome}>
        <legend>Source and compute</legend>
        {!local ? (
          <div className="row">
            <input
              className="input"
              aria-label="Volume file"
              value={spec.path}
              placeholder="/Volumes/catalog/schema/volume/file.csv"
              onChange={(e) => patch({ path: e.target.value })}
            />
            <button className="btn" onClick={selectLocal}>
              Choose local file…
            </button>
          </div>
        ) : (
          <>
            <p>
              Local file · <code>{local}</code>
            </p>
            <label>
              Destination volume folder
              <input className="input" value={folder} onChange={(e) => setFolder(e.target.value)} />
            </label>
            <p>
              Upload to · <code>{remote}</code> · Existing files are preserved.
            </p>
            {confirm}
            <div className="row">
              <button className="btn primary" disabled={!folder || !allowWrite} onClick={upload}>
                Confirm upload
              </button>
              <button
                className="btn"
                onClick={() => {
                  setLocal("");
                  setTyped("");
                }}
              >
                Use existing file
              </button>
            </div>
          </>
        )}
        {!local && (
          <>
            {/\.csv$/i.test(spec.path) && (
              <div className="data-filters">
                <label>
                  <input type="checkbox" checked={spec.header} onChange={(e) => patch({ header: e.target.checked })} />{" "}
                  Header
                </label>
                <select
                  className="input small"
                  aria-label="Delimiter"
                  value={spec.delimiter}
                  onChange={(e) => patch({ delimiter: e.target.value })}
                >
                  <option value=",">Comma</option>
                  <option value=";">Semicolon</option>
                  <option value="|">Pipe</option>
                  <option value={"\t"}>Tab</option>
                </select>
                <select
                  className="input small"
                  aria-label="Quote character"
                  value={spec.quote}
                  onChange={(e) => patch({ quote: e.target.value })}
                >
                  <option value={'"'}>Double quote</option>
                  <option value="'">Single quote</option>
                  <option value="">No quote</option>
                </select>
                <select
                  className="input small"
                  aria-label="Encoding"
                  value={spec.encoding}
                  onChange={(e) => patch({ encoding: e.target.value })}
                >
                  <option>UTF-8</option>
                  <option>ISO-8859-1</option>
                  <option>UTF-16</option>
                </select>
              </div>
            )}
            <select
              className="input"
              aria-label="Warehouse"
              value={spec.warehouseId}
              onChange={(e) => patch({ warehouseId: e.target.value })}
            >
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} · {w.state} · {w.size}
                </option>
              ))}
            </select>
            {!review && (
              <div className="row">
                <button
                  className="btn"
                  disabled={!warehouse || !spec.path}
                  onClick={() => {
                    if (sample) patch({});
                    else plan();
                  }}
                >
                  {sample ? "Reset sample" : "Review inspection"}
                </button>
              </div>
            )}
          </>
        )}
      </fieldset>
      {sample && (
        <section className="card">
          <div className="card-head">
            <h2>
              Sample · {sample.rows?.length ?? 0} rows {sample.truncated && "· Capped"}
            </h2>
          </div>
          <p className="card-body muted">
            Sample only. CSV values start as strings to preserve leading zeros. Type overrides apply during creation.
            Invalid conversions stop creation.
          </p>
          <div className="data-sample">
            <ResultsGrid columns={sample.columns ?? []} rows={sample.rows ?? []} />
          </div>
          <fieldset className="data-form data-import" disabled={!!busy || !!outcome}>
            <legend>New table</legend>
            <div className="data-filters">
              {(["catalog", "schema", "table"] as const).map((k) => (
                <input
                  key={k}
                  className="input small"
                  aria-label={"Destination " + k}
                  value={spec.destination[k]}
                  placeholder={k}
                  onChange={(e) => patch({ destination: { ...spec.destination, [k]: e.target.value } }, false)}
                />
              ))}
            </div>
            <div className="data-scroll">
              <table className="data-columns">
                <thead>
                  <tr>
                    <th>Field · sample type</th>
                    <th>Name</th>
                    <th>Type override</th>
                  </tr>
                </thead>
                <tbody>
                  {spec.fields?.map((f, i) => (
                    <tr key={i}>
                      <th>
                        {f.source} · {sample.columns?.[i].type}
                      </th>
                      <td>
                        <input
                          className="input"
                          aria-label={"New name of " + f.source}
                          value={f.name}
                          onChange={(e) =>
                            patch(
                              { fields: spec.fields!.map((x, j) => (i === j ? { ...x, name: e.target.value } : x)) },
                              false,
                            )
                          }
                        />
                      </td>
                      <td>
                        <select
                          className="input"
                          aria-label={"Type of " + f.source}
                          value={f.type}
                          onChange={(e) =>
                            patch(
                              { fields: spec.fields!.map((x, j) => (i === j ? { ...x, type: e.target.value } : x)) },
                              false,
                            )
                          }
                        >
                          <option value="">Keep type</option>
                          {["STRING", "BIGINT", "DOUBLE", "BOOLEAN", "DATE", "TIMESTAMP"].map((t) => (
                            <option key={t}>{t}</option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!review && (
              <button className="btn" onClick={plan}>
                Review creation
              </button>
            )}
          </fieldset>
        </section>
      )}
      {review && (
        <section className="card card-body data-review">
          <strong>
            {sample ? "New managed Delta table · " + fullName(spec.destination) : "Warehouse inspection"} ·{" "}
            {warehouse?.name}
          </strong>
          <span>
            {spec.path} · {review.sourceVersion}
          </span>
          <pre>{review.sql}</pre>
          {!outcome && !busy && (
            <>
              <p>Warehouse work is billable, including inference. A preview limit only caps returned rows.</p>
              {warehouse?.state !== "RUNNING" && (
                <label>
                  <input type="checkbox" checked={allowStart} onChange={(e) => setAllowStart(e.target.checked)} /> Allow
                  warehouse startup
                </label>
              )}
              {sample && confirm}
              <div className="row">
                <button
                  className="btn primary"
                  disabled={(!!sample && !allowWrite) || (warehouse?.state !== "RUNNING" && !allowStart)}
                  onClick={submit}
                >
                  {sample ? "Confirm and create table" : "Run inspection"}
                </button>
                <button className="btn" onClick={() => setReview(undefined)}>
                  Discard review
                </button>
              </div>
            </>
          )}
          {!!outcome && !busy && (
            <>
              <p role="status">
                {outcome === "created"
                  ? "Creation returned success. Verify the import ID to open the table."
                  : outcome === "verified"
                    ? "Table and import ID verified."
                    : outcome === "different"
                      ? "An existing object has a different import ID. It was not replaced."
                      : outcome === "unseen"
                        ? "No object visible yet. Check remote query status before retrying."
                        : outcome === "failed"
                          ? "Statement failed. Check for any remaining object."
                          : "Outcome unknown. Reconcile with Unity Catalog."}
              </p>
              {outcome === "verified" ? (
                <button className="btn primary" onClick={() => open(spec.destination)}>
                  Open table
                </button>
              ) : (
                <div className="row">
                  <button className="btn" onClick={verify}>
                    Verify destination
                  </button>
                  {["unseen", "different"].includes(outcome) && (
                    <button className="btn" onClick={() => patch({}, false)}>
                      Return to review
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}
      {busy && (
        <p role="status">
          {busy}…{" "}
          <button className="link" onClick={cancel}>
            Cancel
          </button>
        </p>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
