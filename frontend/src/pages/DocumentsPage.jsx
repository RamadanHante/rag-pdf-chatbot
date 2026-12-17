import { useRef, useState } from "react";
import UploadPanel from "../components/UploadPanel.jsx";
import StatusBadge from "../components/StatusBadge.jsx";

const fmtSize = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB");
const fmtDate = (iso) => new Date(iso).toLocaleString();

export default function DocumentsPage({
  documents, activeDoc, uploads, uploadFile, dismissUpload, selectDocument, removeDocument,
  retryDocument, isAccount = false,
}) {
  const replaceRef = useRef(null);
  const [replaceId, setReplaceId] = useState(null);

  const startReplace = (doc) => {
    setReplaceId(doc.id);
    replaceRef.current?.click();
  };
  const canRetry = (doc) =>
    isAccount &&
    (doc.status === "failed" ||
      ((doc.status === "processing" || doc.status === "uploading") &&
        Date.now() - new Date(doc.updated_at || doc.uploaded_at || 0).getTime() > 10 * 60 * 1000));

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <span className="eyebrow">Knowledge base</span>
          <h1>Documents</h1>
        </div>
      </div>
      <UploadPanel uploads={uploads} onUpload={(f) => uploadFile(f)} onDismiss={dismissUpload} />

      <input
        ref={replaceRef}
        type="file"
        accept="application/pdf,.pdf"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f && replaceId) uploadFile(f, replaceId);
          e.target.value = "";
          setReplaceId(null);
        }}
      />

      {!documents.length ? (
        <div className="empty-library-page">
          <div className="empty-mark">PDF</div>
          <h2>No documents yet</h2>
          <p className="muted">Upload a text-based PDF to build your document workspace.</p>
        </div>
      ) : (
        <ul className="doclist">
          {documents.map((d) => (
            <li key={d.id} className={"doc" + (activeDoc?.id === d.id ? " active" : "")}>
              <div className="doc-main">
                <div className="doc-name">{d.name}</div>
                <div className="muted small">
                  {fmtSize(d.size)} · uploaded {fmtDate(d.uploaded_at)}
                  {d.status === "ready" && ` · ${d.pages} pages · ${d.chunks} chunks`}
                </div>
                {d.status === "failed" && <div className="err-text">{d.error}</div>}
              </div>
              <StatusBadge status={d.status} progress={d.progress} />
              <div className="doc-actions">
                <button
                  className="btn"
                  disabled={d.status !== "ready" || activeDoc?.id === d.id}
                  onClick={() => selectDocument(d)}
                >
                  {activeDoc?.id === d.id ? "Active" : "Use for chat"}
                </button>
                <button className="btn" onClick={() => startReplace(d)}>Replace</button>
                {canRetry(d) && (
                  <button className="btn" onClick={() => retryDocument(d)}>
                    Retry processing
                  </button>
                )}
                <button className="btn danger" onClick={() => removeDocument(d)}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
