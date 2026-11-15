import { useEffect, useRef, useState } from "react";
import UploadPanel from "../components/UploadPanel.jsx";
import StatusBadge from "../components/StatusBadge.jsx";

function Sources({ sources }) {
  if (!sources?.length) return null;
  const pages = [...new Set(sources.map((s) => s.page))].sort((a, b) => a - b);
  const name = sources[0].document_name;
  return (
    <details className="sources">
      <summary>
        Sources: {name}, p. {pages.join(", ")}
      </summary>
      {sources.map((s, i) => (
        <blockquote key={i}>
          <div className="small muted">Page {s.page}</div>
          {s.snippet}
        </blockquote>
      ))}
    </details>
  );
}

export default function ChatPage({
  documents, activeDoc, uploads, uploadFile, dismissUpload, selectDocument,
  messages, sending, onAsk, onClear, onGoDocuments,
}) {
  const [text, setText] = useState("");
  const endRef = useRef(null);
  const ready = activeDoc?.status === "ready";
  const hasAnyDoc = documents.length > 0;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  const submit = (e) => {
    e?.preventDefault();
    const q = text.trim();
    if (!q || !ready || sending) return;
    setText("");
    onAsk(q);
  };

  return (
    <div className="chat">
      <UploadPanel uploads={uploads} onUpload={(f) => uploadFile(f)} onDismiss={dismissUpload} compact />

      <div className="docbar">
        {hasAnyDoc ? (
          <>
            <label className="muted small" htmlFor="docsel">Active document</label>
            <select
              id="docsel"
              value={activeDoc?.id || ""}
              onChange={(e) => selectDocument(documents.find((d) => d.id === e.target.value))}
            >
              {!activeDoc && <option value="">Select a document…</option>}
              {documents.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.status})
                </option>
              ))}
            </select>
            {activeDoc && <StatusBadge status={activeDoc.status} progress={activeDoc.progress} />}
            <button className="btn" onClick={onClear} disabled={!messages.length}>
              Clear conversation
            </button>
          </>
        ) : null}
      </div>

      {activeDoc?.status === "failed" && (
        <div className="banner err">{activeDoc.error || "This document could not be processed."}</div>
      )}
      {activeDoc?.status === "processing" && (
        <div className="banner">
          “{activeDoc.name}” is being processed. You can ask questions once it shows Ready.
        </div>
      )}

      <div className="messages" aria-live="polite">
        {!messages.length && (
          <div className="empty">
            {!hasAnyDoc ? (
              <>
                <h2>Upload a PDF to get started</h2>
                <p>Questions about a document can only be answered after you upload a PDF and it is processed.</p>
              </>
            ) : !activeDoc ? (
              <>
                <h2>Choose a document</h2>
                <p>
                  Select one above, or open <button className="link" onClick={onGoDocuments}>Documents</button>.
                </p>
              </>
            ) : ready ? (
              <>
                <h2>Ask about “{activeDoc.name}”</h2>
                <p>Type a question below. Answers come only from this document.</p>
              </>
            ) : null}
          </div>
        )}

        {messages.map((m, i) =>
          m.role === "notice" ? (
            <div key={i} className="notice">{m.text}</div>
          ) : (
            <div key={i} className={"msg " + m.role}>
              <div className="bubble">
                <div className="text">{m.text}</div>
                {m.role === "assistant" && <Sources sources={m.sources} />}
                {m.role === "error" && (
                  <button className="btn small-btn" disabled={sending} onClick={() => onAsk(m.retry, true)}>
                    Try again
                  </button>
                )}
              </div>
            </div>
          )
        )}
        {sending && (
          <div className="msg assistant">
            <div className="bubble typing">Searching the document and thinking…</div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <form className="composer" onSubmit={submit}>
        <textarea
          value={text}
          rows={2}
          maxLength={2000}
          placeholder={ready ? "Ask a question about the document…" : "Upload or select a ready document to ask questions"}
          disabled={!ready}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) submit(e);
          }}
        />
        <button className="btn primary" type="submit" disabled={!ready || sending || !text.trim()}>
          Send
        </button>
      </form>
    </div>
  );
}
