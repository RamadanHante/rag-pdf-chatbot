import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import UploadPanel from "../components/UploadPanel.jsx";
import StatusBadge from "../components/StatusBadge.jsx";

function Sources({ sources }) {
  const pdfSources = (sources || []).filter(
    (source) =>
      source?.type === "pdf" ||
      (!source?.type && source?.document_name && Number.isInteger(source?.page))
  );
  const webSources = (sources || []).filter(
    (source) => source?.type === "web" && safeWebUrl(source?.url)
  );
  const wikipediaSources = (sources || []).filter(
    (source) => source?.type === "wikipedia" && safeWebUrl(source?.url)
  );
  if (!pdfSources.length && !webSources.length && !wikipediaSources.length) {
    return null;
  }

  const pages = [...new Set(pdfSources.map((source) => source.page))].sort(
    (a, b) => a - b
  );
  const name = pdfSources[0]?.document_name;
  return (
    <>
      {pdfSources.length > 0 && (
        <details className="sources">
          <summary>
            <span className="source-icon">PDF</span>
            <span>{name || "PDF sources"}</span>
            <span className="source-pages">
              {pages.map((page) => `p. ${page}`).join("  ")}
            </span>
          </summary>
          {pdfSources.map((source, index) => (
            <blockquote key={source.citation_id || index}>
              <div className="source-page">
                {source.citation_id ? `${source.citation_id} · ` : ""}
                Page {source.page}
              </div>
              {source.snippet}
            </blockquote>
          ))}
        </details>
      )}
      {webSources.length > 0 && (
        <details className="sources">
          <summary>
            <span className="source-icon">WEB</span>
            <span>Web sources</span>
            <span className="source-pages">{webSources.length}</span>
          </summary>
          {webSources.map((source, index) => {
            const url = safeWebUrl(source.url);
            const hostname = source.hostname || new URL(url).hostname;
            return (
              <blockquote key={source.citation_id || source.url || index}>
                <div className="source-page">{source.citation_id || "Web source"}</div>
                <a
                  className="web-source-link"
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {source.title || hostname}
                </a>
                <div className="web-source-host">{hostname}</div>
                {source.snippet && (
                  <p className="web-source-snippet">{source.snippet}</p>
                )}
              </blockquote>
            );
          })}
        </details>
      )}
      {wikipediaSources.length > 0 && (
        <details className="sources">
          <summary>
            <span className="source-icon">WIKI</span>
            <span>Wikipedia sources</span>
            <span className="source-pages">{wikipediaSources.length}</span>
          </summary>
          {wikipediaSources.map((source, index) => {
            const url = safeWebUrl(source.url);
            return (
              <blockquote key={source.citation_id || source.url || index}>
                <div className="source-page">{source.citation_id || "Wikipedia"}</div>
                <a
                  className="web-source-link"
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {source.title || "Wikipedia article"}
                </a>
                <div className="web-source-host">en.wikipedia.org</div>
                {source.snippet && (
                  <p className="web-source-snippet">{source.snippet}</p>
                )}
              </blockquote>
            );
          })}
        </details>
      )}
    </>
  );
}

function safeWebUrl(value) {
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      !url.hostname ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export default function ChatPage({
  documents, activeDoc, uploads, uploadFile, dismissUpload, selectDocument,
  messages, sending, historyLoading, clearing, mode = "normal", onModeChange = () => {},
  onAsk, onClear, onGoDocuments,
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
    if (!q || (mode === "normal" && !ready) || sending) return;
    setText("");
    onAsk(q);
  };

  return (
    <div className="chat">
      <div className="docbar">
        <div className="mode-selector" role="group" aria-label="Chat mode">
          <button
            type="button"
            aria-pressed={mode === "normal"}
            disabled={sending || clearing}
            onClick={() => onModeChange("normal")}
          >
            Normal Chat
          </button>
          <button
            type="button"
            aria-pressed={mode === "agent"}
            disabled={sending || clearing}
            onClick={() => onModeChange("agent")}
          >
            Agent Mode
          </button>
        </div>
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
          </>
        ) : null}
        {(hasAnyDoc || mode === "agent") && (
          <button className="btn" onClick={onClear} disabled={!messages.length || clearing}>
            {clearing ? "Clearing…" : "Clear conversation"}
          </button>
        )}
      </div>

      {activeDoc?.status === "failed" && (
        <div className="banner err">{activeDoc.error || "This document could not be processed."}</div>
      )}
      {activeDoc?.status === "processing" && (
        <div className="banner">
          “{activeDoc.name}” is being processed.
          {mode === "agent"
            ? " You can still ask general-knowledge questions."
            : " You can ask questions once it shows Ready."}
        </div>
      )}

      <div className="messages" aria-live="polite">
        {historyLoading && (
          <div className="notice"><span className="spinner" /> Loading saved conversation…</div>
        )}
        {!messages.length && (
          <div className="empty">
            {mode === "agent" ? (
              <>
                <div className="empty-mark">AI</div>
                <h2>{ready ? `Ask about “${activeDoc.name}” or anything else` : "Ask me anything"}</h2>
                <p>
                  {ready
                    ? "Agent Mode can answer general questions or search the selected PDF when needed."
                    : "Ask a general-knowledge question now, or select a ready PDF for document-grounded answers."}
                </p>
                {ready && (
                  <div className="suggestions">
                    {suggestions.map((suggestion) => (
                      <button type="button" key={suggestion} onClick={() => onAsk(suggestion)} disabled={sending}>
                        {suggestion}
                      </button>
                    ))}
                  </div>
                )}
                {!hasAnyDoc && (
                  <UploadPanel uploads={uploads} onUpload={(f) => uploadFile(f)} onDismiss={dismissUpload} compact />
                )}
              </>
            ) : !hasAnyDoc ? (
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
            <div className="bubble typing">
              {mode === "agent" ? "Agent Mode is thinking…" : "Searching the document and thinking…"}
            </div>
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
            placeholder={
              mode === "agent"
                ? ready
                  ? "Ask anything or ask about the selected PDF…"
                  : "Ask a general question or select a ready PDF…"
                : ready
                  ? "Ask a question about the document…"
                  : "Upload or select a ready document to ask questions"
            }
            disabled={mode === "normal" && !ready}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) submit(e);
            }}
          />
          <button
            className="send-btn"
            type="submit"
            aria-label="Send message"
            disabled={(mode === "normal" && !ready) || sending || !text.trim()}
          >
            <span>Send</span>
            <span aria-hidden="true">↑</span>
          </button>
        </div>
        <div className="composer-hint">
          {mode === "agent" ? "Agent Mode can use general knowledge and search the selected PDF when needed." : "Enter to send · Shift+Enter for a new line"}
        </div>
      </form>
    </div>
  );
}
