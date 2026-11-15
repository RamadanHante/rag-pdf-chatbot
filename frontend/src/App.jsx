import { useCallback, useEffect, useRef, useState } from "react";
import Sidebar from "./components/Sidebar.jsx";
import ChatPage from "./pages/ChatPage.jsx";
import DocumentsPage from "./pages/DocumentsPage.jsx";
import SettingsPage from "./pages/SettingsPage.jsx";
import AboutPage from "./pages/AboutPage.jsx";
import * as api from "./api.js";

const newSessionId = () =>
  (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());

const read = (key, fallback) => {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
};
const write = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
};

export default function App() {
  const [page, setPage] = useState("chat");
  const [menuOpen, setMenuOpen] = useState(false);
  const [health, setHealth] = useState(null); // null = checking, false = offline
  const [documents, setDocuments] = useState([]);
  const [activeId, setActiveId] = useState(read("activeDocId", ""));
  const [uploads, setUploads] = useState([]); // in-flight / failed uploads
  const [messages, setMessages] = useState([]);
  const [sessionId, setSessionId] = useState(newSessionId());
  const [topK, setTopK] = useState(Number(read("topK", "0")) || 0); // 0 = server default
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  // ---- health ----
  useEffect(() => {
    let stop = false;
    const check = () =>
      api.getHealth().then((h) => !stop && setHealth(h)).catch(() => !stop && setHealth(false));
    check();
    const t = setInterval(check, 15000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, []);

  // ---- documents (poll while anything is processing) ----
  const refresh = useCallback(async () => {
    try {
      setDocuments(await api.listDocuments());
    } catch {
      /* health indicator already shows offline */
    }
  }, []);
  useEffect(() => {
    refresh();
  }, [refresh]);
  const anyProcessing = documents.some((d) => d.status === "processing" || d.status === "uploading");
  useEffect(() => {
    if (!anyProcessing) return;
    const t = setInterval(refresh, 1500);
    return () => clearInterval(t);
  }, [anyProcessing, refresh]);

  // Drop an active id that no longer exists.
  useEffect(() => {
    if (activeId && documents.length && !documents.some((d) => d.id === activeId)) setActiveId("");
  }, [documents, activeId]);

  const activeDoc = documents.find((d) => d.id === activeId) || null;

  // ---- active document switching (UC-03) ----
  const selectDocument = useCallback(
    (doc) => {
      if (!doc || doc.id === activeId) return;
      setActiveId(doc.id);
      write("activeDocId", doc.id);
      // New session so earlier turns about another book are not sent to Claude.
      api.clearSession(sessionRef.current);
      setSessionId(newSessionId());
      setMessages((m) =>
        m.length ? [...m, { role: "notice", text: `Now asking questions about “${doc.name}”.` }] : m
      );
    },
    [activeId]
  );

  // ---- upload (FR-01, FR-07) ----
  const uploadFile = useCallback(
    async (file, replaceId) => {
      const tempId = "up-" + Date.now() + Math.random();
      const patch = (p) => setUploads((u) => u.map((x) => (x.id === tempId ? { ...x, ...p } : x)));
      setUploads((u) => [...u, { id: tempId, name: file.name, progress: 0, error: null }]);
      try {
        const doc = await api.uploadDocument(file, (progress) => patch({ progress }));
        setUploads((u) => u.filter((x) => x.id !== tempId));
        if (replaceId) {
          await api.deleteDocument(replaceId).catch(() => {});
        }
        await refresh();
        selectDocument(doc);
      } catch (err) {
        patch({ error: err.message });
      }
    },
    [refresh, selectDocument]
  );
  const dismissUpload = (id) => setUploads((u) => u.filter((x) => x.id !== id));

  // ---- removal (UC-04) ----
  const removeDocument = useCallback(
    async (doc) => {
      if (!window.confirm(`Remove “${doc.name}”? Its searchable data will be deleted.`)) return;
      try {
        await api.deleteDocument(doc.id);
      } catch (err) {
        alert(err.message);
        return;
      }
      if (doc.id === activeId) {
        setActiveId("");
        write("activeDocId", "");
      }
      await refresh();
    },
    [activeId, refresh]
  );

  // ---- chat (FR-08, FR-14, FR-15) ----
  const [sending, setSending] = useState(false);
  const ask = useCallback(
    async (question, isRetry = false) => {
      if (!activeDoc || activeDoc.status !== "ready" || sending) return;
      setSending(true);
      setMessages((m) => {
        let base = m.filter((x) => !x.retry);
        if (isRetry) {
          const last = base.map((x) => x.role).lastIndexOf("user");
          if (last >= 0) base = base.filter((_, i) => i !== last);
        }
        return [...base, { role: "user", text: question }];
      });
      try {
        const res = await api.sendChat({
          document_id: activeDoc.id,
          question,
          session_id: sessionRef.current,
          top_k: topK || undefined,
        });
        setMessages((m) => [...m, { role: "assistant", text: res.answer, sources: res.sources }]);
      } catch (err) {
        setMessages((m) => [...m, { role: "error", text: err.message, retry: question }]);
      } finally {
        setSending(false);
      }
    },
    [activeDoc, sending, topK]
  );

  const clearConversation = useCallback(() => {
    api.clearSession(sessionRef.current);
    setSessionId(newSessionId());
    setMessages([]);
  }, []);

  const updateTopK = (v) => {
    setTopK(v);
    write("topK", String(v));
  };

  const goto = (p) => {
    setPage(p);
    setMenuOpen(false);
  };

  const shared = {
    documents, activeDoc, uploads, selectDocument, uploadFile, dismissUpload, removeDocument,
  };

  return (
    <div className="app">
      <Sidebar page={page} onNavigate={goto} health={health} open={menuOpen} />
      <div className="main">
        <header className="topbar">
          <button className="icon-btn" aria-label="Toggle menu" onClick={() => setMenuOpen((o) => !o)}>
            ☰
          </button>
          <strong>RAG PDF Chatbot</strong>
        </header>
        <main className="content">
          {page === "chat" && (
            <ChatPage
              {...shared}
              messages={messages}
              sending={sending}
              onAsk={ask}
              onClear={clearConversation}
              onGoDocuments={() => goto("documents")}
            />
          )}
          {page === "documents" && <DocumentsPage {...shared} />}
          {page === "settings" && <SettingsPage topK={topK} onTopK={updateTopK} />}
          {page === "about" && <AboutPage />}
        </main>
      </div>
      {menuOpen && <div className="scrim" onClick={() => setMenuOpen(false)} />}
    </div>
  );
}
