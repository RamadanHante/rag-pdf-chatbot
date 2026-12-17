const MAIN_ITEMS = [
  { id: "chat", label: "Chat", glyph: "C" },
  { id: "coder", label: "Coder", glyph: "</>" },
  { id: "quiz", label: "Quiz", glyph: "Q" },
  { id: "documents", label: "Library", glyph: "D" },
  { id: "byoks", label: "BYOKS", glyph: "K" },
];
const FOOTER_ITEMS = [
  { id: "settings", label: "Settings", glyph: "S" },
  { id: "about", label: "About", glyph: "A" },
];

function statusInfo(health) {
  if (health === null) return { cls: "warn", text: "Checking…" };
  if (health === false) return { cls: "bad", text: "Backend offline" };
  if (!health.llm_configured) return { cls: "warn", text: "API key missing" };
  return { cls: "good", text: "System ready" };
}

export default function Sidebar({
  page,
  onNavigate,
  health,
  open,
  documents = [],
  activeDoc,
  onSelectDocument,
  onNewConversation,
  onUploadDocument,
}) {
  const s = statusInfo(health);
  return (
    <aside id="app-sidebar" className={"sidebar" + (open ? " open" : "")}>
      <div className="brand">
        <span className="brand-mark">PDF</span>
        <div>
          <strong>DocuMind</strong>
          <span>AI document assistant</span>
        </div>
      </div>

      <button className="new-chat" onClick={onNewConversation} disabled={!activeDoc}>
        <span aria-hidden="true">+</span>
        New conversation
      </button>

      <nav className="nav-list" aria-label="Main navigation">
        {MAIN_ITEMS.map((i) => (
          <button
            key={i.id}
            className={"nav-item" + (page === i.id ? " active" : "")}
            onClick={() => onNavigate(i.id)}
          >
            <span className="nav-glyph" aria-hidden="true">{i.glyph}</span>
            <span>{i.label}</span>
          </button>
        ))}
      </nav>

      <div className="library-heading">
        <span>Documents</span>
        <button type="button" aria-label="Upload document" onClick={onUploadDocument}>+</button>
      </div>
      <div className="sidebar-library">
        {documents.length ? documents.map((doc) => (
          <button
            type="button"
            key={doc.id}
            className={"library-doc" + (activeDoc?.id === doc.id ? " active" : "")}
            onClick={() => {
              onSelectDocument(doc);
              onNavigate("chat");
            }}
          >
            <span className="pdf-icon">PDF</span>
            <span className="library-doc-copy">
              <strong>{doc.name}</strong>
              <small className={"library-status " + doc.status}>
                {doc.status === "ready" ? "Ready" : doc.status === "processing" ? `Processing ${doc.progress || 0}%` : doc.status}
              </small>
            </span>
          </button>
        )) : (
          <button type="button" className="empty-library" onClick={onUploadDocument}>
            Upload your first PDF
          </button>
        )}
      </div>

      <nav className="sidebar-footer-nav" aria-label="Settings and information">
        {FOOTER_ITEMS.map((i) => (
          <button
            key={i.id}
            className={"nav-item" + (page === i.id ? " active" : "")}
            onClick={() => onNavigate(i.id)}
          >
            <span className="nav-glyph" aria-hidden="true">{i.glyph}</span>
            <span>{i.label}</span>
          </button>
        ))}
      </nav>
      <div className="status">
        <span className={"dot " + s.cls} /> {s.text}
      </div>
    </aside>
  );
}
