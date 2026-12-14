import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import UploadPanel from "../components/UploadPanel.jsx";
import StatusBadge from "../components/StatusBadge.jsx";
import QuizGenerator from "../components/QuizGenerator.jsx";
import QuizCard from "../components/QuizCard.jsx";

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
  messages, sending, historyLoading, clearing, mode = "normal", onModeChange = () => {},
  onAsk, onClear, onGoDocuments, quiz = null, quizKey = "", quizLoading = false,
  quizError = "", onGenerateQuiz = () => {}, onRetryQuiz = () => {},
}) {
  const [text, setText] = useState("");
  const [quizOpen, setQuizOpen] = useState(false);
  const endRef = useRef(null);
  const ready = activeDoc?.status === "ready";
  const hasAnyDoc = documents.length > 0;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending, quiz, quizLoading]);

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
        <button
          className="btn quiz-toggle"
          type="button"
          aria-expanded={quizOpen}
          onClick={() => setQuizOpen((open) => !open)}
        >
          {quizOpen ? "Close quiz" : "Create quiz"}
        </button>
      </div>

      {quizOpen && (
        <QuizGenerator
          activeDoc={activeDoc}
          loading={quizLoading}
          error={quizError}
          onGenerate={onGenerateQuiz}
          onRetry={onRetryQuiz}
        />
      )}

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
        {!messages.length && !quiz && !quizLoading && (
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
        {quizLoading && (
          <div className="quiz-loading notice" role="status">
            <span className="spinner" /> Generating your quiz…
          </div>
        )}
        {quiz && (
          <div className="quiz-message">
            <QuizCard key={quizKey} quiz={quiz} />
          </div>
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
