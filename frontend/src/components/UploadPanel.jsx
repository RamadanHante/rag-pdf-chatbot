import { useRef, useState } from "react";

export default function UploadPanel({ uploads, onUpload, onDismiss, compact }) {
  const inputRef = useRef(null);
  const [drag, setDrag] = useState(false);

  const pick = (files) => {
    [...files].forEach((f) => onUpload(f));
    if (inputRef.current) inputRef.current.value = "";
  };

  return (
    <section className={"upload" + (drag ? " drag" : "") + (compact ? " compact" : "")}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); pick(e.dataTransfer.files); }}
    >
      <div className="upload-row">
        <div>
          <strong>Upload a PDF</strong>
          <div className="muted small">Text-based PDF files only. Drag &amp; drop or choose a file.</div>
        </div>
        <button className="btn primary" onClick={() => inputRef.current?.click()}>
          Choose PDF
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="application/pdf,.pdf"
          hidden
          onChange={(e) => pick(e.target.files)}
        />
      </div>
      {uploads.map((u) => (
        <div key={u.id} className={"upload-item" + (u.error ? " err" : "")}>
          <div className="upload-name">{u.name}</div>
          {u.error ? (
            <div className="err-text">
              {u.error} <button className="link" onClick={() => onDismiss(u.id)}>Dismiss</button>
            </div>
          ) : (
            <div
              className={`progress${typeof u.progress === "number" ? "" : " indeterminate"}`}
              role="progressbar"
              aria-label={`Uploading ${u.name}`}
              aria-valuemin="0"
              aria-valuemax="100"
              aria-valuenow={typeof u.progress === "number" ? u.progress : undefined}
              aria-valuetext={typeof u.progress === "number" ? undefined : "Upload progress unavailable"}
            >
              <div
                style={{
                  width: typeof u.progress === "number" ? `${u.progress}%` : "35%",
                }}
              />
              <span>
                {typeof u.progress === "number" ? `Uploading ${u.progress}%` : "Uploading…"}
              </span>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}
