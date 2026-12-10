import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import UploadPanel from "../components/UploadPanel.jsx";
import StatusBadge from "../components/StatusBadge.jsx";

function Sources({ sources }) {
  if (!sources?.length) return null;
  const pages = [...new Set(sources.map((s) => s.page))].sort((a, b) => a - b);
  const name = sources[0].document_name;
  return (
    <details className="sources">
      <summary>
        <span className="source-icon">SRC</span>
        <span>{name}</span>
        <span className="source-pages">{pages.map((page) => `p. ${page}`).join("  ")}</span>
      </summary>
      {sources.map((s, i) => (
        <blockquote key={i}>
          <div className="source-page">Page {s.page}</div>
          {s.snippet}
        </blockquote>
      ))}
    </details>
  );
}

export default function ChatPage({
  documents, activeDoc, uploads, uploadFile, dismissUpload, selectDocument,
  messages, sending, historyLoading, clearing, onAsk, onClear, onGoDocuments,
}) {
  const [text, setText] = useState("");
  const endRef = useRef(null);
  const ready = activeDoc?.status === "ready";
  const hasAnyDoc = documents.length > 0;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  const suggestions = [
    "Summarize the key points",
    "What are the main conclusions?",
    "Explain this document simply",
  ];

  const submit = (e) => {
    e?.preventDefault();
    const q = text.trim();
    if (!q || !ready || sending) return;
    setText("");
    onAsk(q);
  };

  return (
    <div className="chat">
      <div className="docbar">
        {hasAnyDoc ? (
          <>
            <div className="docbar-context">
              <span>Working with</span>
              <strong>{activeDoc?.name || "Choose a document"}</strong>
            </div>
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
            <button className="btn" onClick={onClear} disabled={!messages.length || clearing}>
              {clearing ? "Clearing…" : "Clear conversation"}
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
        {historyLoading && (
          <div className="notice"><span className="spinner" /> Loading saved conversation…</div>
        )}
        {!messages.length && (
          <div className="empty">
            {!hasAnyDoc ? (
              <>
                <div className="empty-mark">PDF</div>
                <h2>Start with a document</h2>
                <p>Upload a text-based PDF to begin grounded, source-cited conversations.</p>
                <UploadPanel uploads={uploads} onUpload={(f) => uploadFile(f)} onDismiss={dismissUpload} compact />
              </>
            ) : !activeDoc ? (
              <>
                <div className="empty-mark">DOC</div>
                <h2>Choose a document</h2>
                <p>
                  Select one above, or open <button className="link" onClick={onGoDocuments}>Documents</button>.
                </p>
              </>
            ) : ready ? (
              <>
                <div className="empty-mark">AI</div>
                <h2>Ask about “{activeDoc.name}”</h2>
                <p>Get answers grounded in this document, with page references attached.</p>
                <div className="suggestions">
                  {suggestions.map((suggestion) => (
                    <button type="button" key={suggestion} onClick={() => onAsk(suggestion)} disabled={sending}>
                      {suggestion}
                    </button>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        )}

        {messages.map((m, i) =>
          m.role === "notice" ? (
            <div key={i} className="notice">{m.text}</div>
          ) : (
            <div key={i} className={"msg " + m.role}>
              {m.role !== "notice" && (
                <div className={"avatar " + m.role} aria-hidden="true">
                  {m.role === "user" ? "You" : "AI"}
                </div>
              )}
              <div className="bubble">
                <div className={"text " + (m.role === "assistant" ? "markdown-content" : "")}>
                  {m.role === "assistant" ? (
                    <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>
                      {m.text}
                    </ReactMarkdown>
                  ) : m.text}
                </div>
                {m.role === "assistant" && <Sources sources={m.sources} />}
                {m.role === "error" && (
                  <button
                    className="btn small-btn"
                    disabled={sending}
                    onClick={() => onAsk(m.retry, true, m.requestId)}
                  >
                    Try again
                  </button>
                )}
              </div>
            </div>
          )
        )}
        {sending && (
          <div className="msg assistant">
            <div className="avatar assistant" aria-hidden="true">AI</div>
            <div className="bubble typing">Searching the document and thinking…</div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <form className="composer" onSubmit={submit}>
        <div className="composer-inner">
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
          <button className="send-btn" type="submit" aria-label="Send message" disabled={!ready || sending || !text.trim()}>
            <span>Send</span>
            <span aria-hidden="true">↑</span>
          </button>
        </div>
        <div className="composer-hint">Enter to send · Shift+Enter for a new line</div>
      </form>
    </div>
  );
}
