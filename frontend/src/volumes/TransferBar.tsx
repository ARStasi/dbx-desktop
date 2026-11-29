import { VolumeService, type TransferProgress } from "../../bindings/dbx-desktop";
import { VolIcon } from "./Icons";
import { formatBytes } from "./paths";

const KIND_LABELS: Record<string, string> = {
  upload: "Uploading",
  download: "Downloading",
  move: "Moving",
  copy: "Copying",
  delete: "Deleting",
};

const DONE_LABELS: Record<string, string> = {
  upload: "Uploaded",
  download: "Downloaded",
  move: "Moved",
  copy: "Copied",
  delete: "Deleted",
};

export function TransferBar(props: {
  transfers: TransferProgress[];
  onDismiss: (id: string) => void;
}) {
  if (props.transfers.length === 0) return null;

  return (
    <div className="vol-transfers" role="status" aria-live="polite">
      {props.transfers.map((t) => {
        const running = t.status === "running";
        const pct =
          t.bytesTotal > 0
            ? Math.min(100, Math.round((t.bytesDone / t.bytesTotal) * 100))
            : t.filesTotal > 0
              ? Math.min(100, Math.round((t.filesDone / t.filesTotal) * 100))
              : running
                ? 0
                : 100;

        const verb = running
          ? KIND_LABELS[t.kind] ?? "Working"
          : t.status === "done"
            ? DONE_LABELS[t.kind] ?? "Finished"
            : t.status === "cancelled"
              ? "Cancelled"
              : "Failed";

        const detail =
          t.bytesTotal > 0
            ? `${formatBytes(t.bytesDone)} / ${formatBytes(t.bytesTotal)}${t.filesTotal > 1 ? ` · ${t.filesDone}/${t.filesTotal} files` : ""}`
            : t.filesTotal > 0
              ? `${t.filesDone} of ${t.filesTotal} ${t.filesTotal === 1 ? "item" : "items"}`
              : "";

        return (
          <div key={t.id} className={`vol-transfer ${t.status}`}>
            <div className="vol-transfer-top">
              <div className="vol-transfer-label">
                {running ? (
                  <span className="spinner small" aria-hidden="true" />
                ) : t.status === "done" ? (
                  <VolIcon kind="check" className="ok" />
                ) : (
                  <VolIcon kind="x" className="danger-ic" />
                )}
                <strong>{verb}</strong>
                {t.currentItem && <span className="mono vol-transfer-item">{t.currentItem}</span>}
                {detail && <span className="muted">{detail}</span>}
                {t.error && <span className="vol-transfer-err">{t.error}</span>}
              </div>
              <div className="vol-transfer-acts">
                {running ? (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => VolumeService.CancelTransfer(t.id).catch(() => {})}
                  >
                    Cancel
                  </button>
                ) : (
                  <>
                    {t.kind === "download" && t.status === "done" && t.destPath && (
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => VolumeService.RevealLocalPath(t.destPath).catch(() => {})}
                      >
                        Show in folder
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn"
                      title="Dismiss"
                      aria-label="Dismiss transfer"
                      onClick={() => props.onDismiss(t.id)}
                    >
                      <VolIcon kind="x" size={12} />
                    </button>
                  </>
                )}
              </div>
            </div>
            {running && (
              <div className="vol-progress">
                <div
                  className={t.bytesTotal === 0 && t.filesTotal === 0 ? "vol-progress-fill indeterminate" : "vol-progress-fill"}
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
