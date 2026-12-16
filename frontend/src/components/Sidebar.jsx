const ITEMS = [
  { id: "chat", label: "Chat", glyph: "C" },
  { id: "quiz", label: "Quiz", glyph: "Q" },
  { id: "documents", label: "Library", glyph: "D" },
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
  theme = "dark",
  onThemeChange,
}) {
  const s = statusInfo(health);
  return (
    <aside className={"sidebar" + (open ? " open" : "")}>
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
        {ITEMS.map((i) => (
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

      <div className="theme-control" role="group" aria-label="Theme">
        <button
          type="button"
          className={"theme-option" + (theme === "light" ? " active" : "")}
          aria-pressed={theme === "light"}
          onClick={() => onThemeChange("light")}
        >
          <span aria-hidden="true">☀️</span> Light
        </button>
        <button
          type="button"
          className={"theme-option" + (theme === "dark" ? " active" : "")}
          aria-pressed={theme === "dark"}
          onClick={() => onThemeChange("dark")}
        >
          <span aria-hidden="true">🌙</span> Dark
        </button>
      </div>
      <div className="status">
        <span className={"dot " + s.cls} /> {s.text}
      </div>
    </aside>
  );
}
