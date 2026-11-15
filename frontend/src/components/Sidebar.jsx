const ITEMS = [
  { id: "chat", label: "Chat", icon: "💬" },
  { id: "documents", label: "Documents", icon: "📄" },
  { id: "settings", label: "Settings", icon: "⚙️" },
  { id: "about", label: "About", icon: "ℹ️" },
];

function statusInfo(health) {
  if (health === null) return { cls: "warn", text: "Checking…" };
  if (health === false) return { cls: "bad", text: "Backend offline" };
  if (!health.llm_configured) return { cls: "warn", text: "API key missing" };
  return { cls: "good", text: "System ready" };
}

export default function Sidebar({ page, onNavigate, health, open }) {
  const s = statusInfo(health);
  return (
    <aside className={"sidebar" + (open ? " open" : "")}>
      <div className="brand">
        <span className="logo">📚</span>
        <span>RAG PDF Chatbot</span>
      </div>
      <nav>
        {ITEMS.map((i) => (
          <button
            key={i.id}
            className={"nav-item" + (page === i.id ? " active" : "")}
            onClick={() => onNavigate(i.id)}
          >
            <span aria-hidden>{i.icon}</span> {i.label}
          </button>
        ))}
      </nav>
      <div className="status">
        <span className={"dot " + s.cls} /> {s.text}
      </div>
    </aside>
  );
}
