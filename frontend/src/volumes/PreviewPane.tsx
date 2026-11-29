import { useEffect, useMemo, useState } from "react";
import { VolumeService, type VolumeEntry, type VolumeSummary } from "../../bindings/dbx-desktop";
import type { Preview } from "../../bindings/dbx-desktop/internal/volumes/models";
import { errorText, openExternal, relativeTime } from "../lib";
import { VolIcon } from "./Icons";
import { databricksVolumeUrl, fileKindInfo, formatBytes } from "./paths";

export function PreviewPane(props: {
  profile: string;
  host: string;
  isProd: boolean;
  currentPath: string;
  volumeInfo: VolumeSummary | null;
  selected: VolumeEntry[];
  onClose: () => void;
  onDownload: (entry: VolumeEntry) => void;
  onOpenLocally: (entry: VolumeEntry) => void;
  onCopyPath: (path: string) => void;
  onQueryInSQL: (filePath: string) => void;
  onSaved: () => void;
  onConfirmProdSave: (name: string, saveFn: () => Promise<void>) => void;
}) {
  const single = props.selected.length === 1 ? props.selected[0] : null;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [csvMode, setCsvMode] = useState<"table" | "raw">("table");
  const [prettyJson, setPrettyJson] = useState(true);
  const [wrap, setWrap] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setEditing(false);
    setDraft("");
    setError("");
    if (!single || single.isDir) {
      setPreview(null);
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    setPreview(null);
    VolumeService.PreviewFile(props.profile, single.path)
      .then((p) => {
        if (!live) return;
        setPreview(p);
        setCsvMode("table");
        setDraft(p.text ?? "");
      })
      .catch((e) => live && setError(errorText(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [props.profile, single?.path, single?.isDir, single?.modified, single?.size]);

  const formattedText = useMemo(() => {
    if (!preview?.text) return "";
    if (preview.kind === "json" && prettyJson && !preview.truncated) {
      try {
        return JSON.stringify(JSON.parse(preview.text), null, 2);
      } catch {
        return preview.text;
      }
    }
    return preview.text;
  }, [preview, prettyJson]);

  const performSave = async () => {
    if (!single) return;
    setSaving(true);
    setError("");
    try {
      await VolumeService.SaveTextContent(props.profile, single.path, draft);
      setEditing(false);
      const updated = await VolumeService.PreviewFile(props.profile, single.path);
      setPreview(updated);
      setDraft(updated.text ?? "");
      props.onSaved();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const handleSave = () => {
    if (!single) return;
    if (props.isProd) {
      props.onConfirmProdSave(single.name, performSave);
      return;
    }
    performSave();
  };

  const webUrl = databricksVolumeUrl(props.host, single?.path ?? props.currentPath);

  return (
    <aside className="vol-preview" aria-label="Inspector and preview">
      <div className="vol-preview-head">
        <div className="vol-preview-title">
          {single ? (
            <>
              <VolIcon
                kind={fileKindInfo(single.isDir, single.ext).icon}
                className={single.isDir ? "kind-vol-dir" : "kind-vol-file"}
                size={15}
              />
              <strong title={single.name}>{single.name}</strong>
            </>
          ) : props.selected.length > 1 ? (
            <strong>{props.selected.length} items selected</strong>
          ) : (
            <>
              <VolIcon kind="volume" className="kind-volume" size={15} />
              <strong>{props.volumeInfo?.name || "Volume details"}</strong>
            </>
          )}
        </div>
        <button type="button" className="icon-btn" title="Close preview (Space)" aria-label="Close preview" onClick={props.onClose}>
          <VolIcon kind="x" />
        </button>
      </div>

      {single ? (
        <div className="vol-preview-body">
          <div className="vol-preview-actions">
            <button type="button" className="btn small" onClick={() => props.onDownload(single)}>
              <VolIcon kind="download" size={13} /> Download
            </button>
            {!single.isDir && (
              <button type="button" className="btn small" onClick={() => props.onOpenLocally(single)}>
                <VolIcon kind="openLocal" size={13} /> Open locally
              </button>
            )}
            <button type="button" className="btn small" onClick={() => props.onCopyPath(single.path)}>
              <VolIcon kind="link" size={13} /> Copy path
            </button>
            {!single.isDir && fileKindInfo(false, single.ext).queryable && (
              <button type="button" className="btn small primary" onClick={() => props.onQueryInSQL(single.path)}>
                <VolIcon kind="sql" size={13} /> Query in SQL
              </button>
            )}
          </div>

          <dl className="vol-meta">
            <dt>Kind</dt>
            <dd>{fileKindInfo(single.isDir, single.ext).label}</dd>
            {!single.isDir && (
              <>
                <dt>Size</dt>
                <dd className="mono">{formatBytes(single.size)}</dd>
              </>
            )}
            {single.modified > 0 && (
              <>
                <dt>Modified</dt>
                <dd title={new Date(single.modified).toLocaleString()}>{relativeTime(single.modified)}</dd>
              </>
            )}
            <dt>Path</dt>
            <dd className="mono vol-meta-path" title={single.path}>
              {single.path}
            </dd>
          </dl>

          {!single.isDir && (
            <div className="vol-preview-stage">
              {loading ? (
                <div className="vol-preview-note">
                  <span className="spinner" aria-hidden="true" /> Loading preview…
                </div>
              ) : error ? (
                <div className="vol-preview-note error">{error}</div>
              ) : preview ? (
                <>
                  {(preview.kind === "text" || preview.kind === "json" || preview.kind === "csv") && (
                    <div className="vol-preview-bar">
                      <div className="vol-preview-toggles">
                        {preview.kind === "csv" && !editing && (
                          <>
                            <button
                              type="button"
                              className={csvMode === "table" ? "vol-seg active" : "vol-seg"}
                              onClick={() => setCsvMode("table")}
                            >
                              Table
                            </button>
                            <button
                              type="button"
                              className={csvMode === "raw" ? "vol-seg active" : "vol-seg"}
                              onClick={() => setCsvMode("raw")}
                            >
                              Raw
                            </button>
                          </>
                        )}
                        {preview.kind === "json" && !editing && !preview.truncated && (
                          <button
                            type="button"
                            className={prettyJson ? "vol-seg active" : "vol-seg"}
                            onClick={() => setPrettyJson((v) => !v)}
                          >
                            Pretty
                          </button>
                        )}
                        {(editing || preview.kind !== "csv" || csvMode === "raw") && (
                          <button
                            type="button"
                            className={wrap ? "vol-seg active" : "vol-seg"}
                            onClick={() => setWrap((v) => !v)}
                          >
                            Wrap
                          </button>
                        )}
                      </div>
                      {preview.editable && !editing && (
                        <button type="button" className="btn small" onClick={() => setEditing(true)}>
                          <VolIcon kind="edit" size={12} /> Edit
                        </button>
                      )}
                      {editing && (
                        <div className="vol-edit-btns">
                          <button
                            type="button"
                            className="btn small"
                            disabled={saving}
                            onClick={() => {
                              setEditing(false);
                              setDraft(preview.text ?? "");
                            }}
                          >
                            Cancel
                          </button>
                          <button type="button" className="btn small primary" disabled={saving} onClick={handleSave}>
                            {saving ? "Saving…" : "Save"}
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {editing ? (
                    <textarea
                      className={wrap ? "vol-editor mono wrap" : "vol-editor mono"}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                          e.preventDefault();
                          handleSave();
                        }
                      }}
                      spellCheck={false}
                      aria-label={`Edit ${single.name}`}
                    />
                  ) : preview.kind === "image" && preview.dataUrl ? (
                    <div className="vol-img-wrap">
                      <img src={preview.dataUrl} alt={single.name} />
                    </div>
                  ) : preview.kind === "csv" && csvMode === "table" && preview.columns ? (
                    <div className="vol-csv-wrap">
                      <table className="vol-csv-table">
                        <thead>
                          <tr>
                            {preview.columns.map((col, idx) => (
                              <th key={idx}>{col || `col_${idx + 1}`}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {(preview.rows ?? []).map((row, rIdx) => (
                            <tr key={rIdx}>
                              {(preview.columns ?? []).map((_, cIdx) => (
                                <td key={cIdx}>{row?.[cIdx] ?? ""}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <div className="vol-preview-foot muted">
                        Showing {preview.rows?.length ?? 0} preview rows
                        {preview.truncated ? " (first 256 KB of file)" : ""}
                      </div>
                    </div>
                  ) : preview.kind === "binary" ? (
                    <div className="vol-binary-card">
                      <VolIcon kind={fileKindInfo(false, single.ext).icon} size={32} className="muted" />
                      <p className="muted">{preview.note || "Binary file."}</p>
                    </div>
                  ) : (
                    <div className="vol-code-wrap">
                      <pre className={wrap ? "vol-code mono wrap" : "vol-code mono"}>{formattedText || "(empty file)"}</pre>
                      {preview.truncated && (
                        <div className="vol-preview-foot muted">
                          Showing first 256 KB of {formatBytes(preview.totalSize)}. Download or open locally to see all.
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : null}
            </div>
          )}
        </div>
      ) : props.selected.length > 1 ? (
        <div className="vol-preview-body">
          <p className="muted">
            {props.selected.filter((x) => x.isDir).length} folders, {props.selected.filter((x) => !x.isDir).length} files
            {" · "}
            {formatBytes(props.selected.reduce((sum, x) => sum + (x.isDir ? 0 : x.size), 0))} total file size.
          </p>
        </div>
      ) : (
        <div className="vol-preview-body">
          <dl className="vol-meta">
            <dt>Path</dt>
            <dd className="mono vol-meta-path">{props.currentPath || "—"}</dd>
            {props.volumeInfo && (
              <>
                <dt>Volume</dt>
                <dd className="mono">{props.volumeInfo.fullName}</dd>
                <dt>Type</dt>
                <dd>{props.volumeInfo.type || "MANAGED"}</dd>
                {props.volumeInfo.owner && (
                  <>
                    <dt>Owner</dt>
                    <dd>{props.volumeInfo.owner}</dd>
                  </>
                )}
                {props.volumeInfo.storageLocation && (
                  <>
                    <dt>Storage</dt>
                    <dd className="mono vol-meta-path">{props.volumeInfo.storageLocation}</dd>
                  </>
                )}
                {props.volumeInfo.comment && (
                  <>
                    <dt>Comment</dt>
                    <dd>{props.volumeInfo.comment}</dd>
                  </>
                )}
              </>
            )}
          </dl>
          {webUrl && (
            <button type="button" className="btn small" onClick={() => openExternal(webUrl)}>
              <VolIcon kind="external" size={13} /> Open in Databricks
            </button>
          )}
        </div>
      )}
    </aside>
  );
}
