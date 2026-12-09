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

const readSessionMap = () => {
  try {
    const value = JSON.parse(read("chatSessions", "{}"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
};

const writeSessionMap = (value) => write("chatSessions", JSON.stringify(value));

const readTheme = () => {
  const theme = read("theme", "dark");
  return theme === "light" ? "light" : "dark";
};

export default function App() {
  const [page, setPage] = useState("chat");
  const [menuOpen, setMenuOpen] = useState(false);
  const [health, setHealth] = useState(null); // null = checking, false = offline
  const [documents, setDocuments] = useState([]);
  const [activeId, setActiveId] = useState(read("activeDocId", ""));
  const [uploads, setUploads] = useState([]); // in-flight / failed uploads
  const [messages, setMessages] = useState([]);
  const [sessionId, setSessionId] = useState(() => readSessionMap()[read("activeDocId", "")] || "");
  const [topK, setTopK] = useState(Number(read("topK", "0")) || 0); // 0 = server default
  const [historyLoading, setHistoryLoading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [theme, setTheme] = useState(readTheme);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const chatRequestsRef = useRef(new Set());
  const historyRequestRef = useRef(0);
  const historyLoadKeyRef = useRef("");

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    write("theme", theme);
  }, [theme]);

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
    if (activeId && documents.length && !documents.some((d) => d.id === activeId)) {
      const map = readSessionMap();
      delete map[activeId];
      writeSessionMap(map);
      setActiveId("");
      write("activeDocId", "");
      setSessionId("");
      setMessages([]);
    }
    if (documents.length) {
      const map = readSessionMap();
      const ids = new Set(documents.map((d) => d.id));
      let changed = false;
      Object.keys(map).forEach((id) => {
        if (!ids.has(id)) {
          delete map[id];
          changed = true;
        }
      });
      if (changed) writeSessionMap(map);
    }
  }, [documents, activeId]);

  const activeDoc = documents.find((d) => d.id === activeId) || null;

  // Restore one persisted session per document on startup and document switching.
  useEffect(() => {
    if (!activeId || !activeDoc) return;
    const loadKey = `${activeId}:${activeDoc.status}:${activeDoc.progress}`;
    if (historyLoadKeyRef.current === loadKey) return;
    historyLoadKeyRef.current = loadKey;

    let map = readSessionMap();
    let sid = map[activeId];
    if (!sid) {
      sid = newSessionId();
      map = { ...map, [activeId]: sid };
      writeSessionMap(map);
      setSessionId(sid);
      sessionRef.current = sid;
      setMessages([]);
      setHistoryLoading(false);
      return;
    }

    const requestId = ++historyRequestRef.current;
    setSessionId(sid);
    sessionRef.current = sid;
    setHistoryLoading(true);
    setMessages([]);
    api.getSessionHistory(sid, activeId).then((session) => {
      if (requestId !== historyRequestRef.current || activeIdRef.current !== activeId) return;
      setMessages(
        (session.messages || []).map((m) =>
          m.role === "assistant"
            ? { role: "assistant", text: m.content, sources: m.sources || [] }
            : { role: "user", text: m.content }
        )
      );
    }).catch((err) => {
      if (requestId !== historyRequestRef.current || activeIdRef.current !== activeId) return;
      if (/not found|different document/i.test(err.message)) {
        const nextMap = readSessionMap();
        delete nextMap[activeId];
        const nextSid = newSessionId();
        nextMap[activeId] = nextSid;
        writeSessionMap(nextMap);
        setSessionId(nextSid);
        sessionRef.current = nextSid;
        setMessages([]);
      } else {
        setMessages([{ role: "notice", text: "Could not load the saved conversation. You can still ask a new question." }]);
      }
    }).finally(() => {
      if (requestId === historyRequestRef.current && activeIdRef.current === activeId) {
        setHistoryLoading(false);
      }
    });
  }, [activeId, activeDoc]);

  // ---- active document switching (UC-03) ----
  const selectDocument = useCallback(
    (doc) => {
      if (!doc || doc.id === activeId) return;
      historyRequestRef.current++;
      historyLoadKeyRef.current = "";
      setActiveId(doc.id);
      activeIdRef.current = doc.id;
      write("activeDocId", doc.id);
      const map = readSessionMap();
      const sid = map[doc.id] || newSessionId();
      map[doc.id] = sid;
      writeSessionMap(map);
      setSessionId(sid);
      sessionRef.current = sid;
      setMessages([]);
      setHistoryLoading(true);
      setSending(false);
      setClearing(false);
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
          const map = readSessionMap();
          delete map[replaceId];
          writeSessionMap(map);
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
      const map = readSessionMap();
      delete map[doc.id];
      writeSessionMap(map);
      if (doc.id === activeId) {
        setActiveId("");
        write("activeDocId", "");
        setSessionId("");
        sessionRef.current = "";
        setMessages([]);
      }
      await refresh();
    },
    [activeId, refresh]
  );

  // ---- chat (FR-08, FR-14, FR-15) ----
  const [sending, setSending] = useState(false);
  const ask = useCallback(
    async (question, isRetry = false, retryRequestId = null) => {
      if (!activeDoc || activeDoc.status !== "ready" || sending) return;
      const docId = activeDoc.id;
      const requestSessionId = sessionRef.current;
      const requestKey = `${docId}:${requestSessionId}`;
      if (chatRequestsRef.current.has(requestKey)) return;
      chatRequestsRef.current.add(requestKey);
      const requestId = retryRequestId || newSessionId();
      const historyRequestId = ++historyRequestRef.current;
      setHistoryLoading(false);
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
          document_id: docId,
          question,
          session_id: requestSessionId,
          request_id: requestId,
          top_k: topK || undefined,
        });
        if (
          historyRequestId !== historyRequestRef.current ||
          activeIdRef.current !== docId ||
          sessionRef.current !== requestSessionId
        ) return;
        setMessages((m) => [...m, { role: "assistant", text: res.answer, sources: res.sources }]);
      } catch (err) {
        if (
          historyRequestId !== historyRequestRef.current ||
          activeIdRef.current !== docId ||
          sessionRef.current !== requestSessionId
        ) return;
        setMessages((m) => [
          ...m,
          { role: "error", text: err.message, retry: question, requestId },
        ]);
      } finally {
        chatRequestsRef.current.delete(requestKey);
        if (historyRequestId === historyRequestRef.current) setSending(false);
      }
    },
    [activeDoc, sending, topK]
  );

  const clearConversation = useCallback(async () => {
    const sid = sessionRef.current;
    const docId = activeIdRef.current;
    historyRequestRef.current++;
    setSending(false);
    if (!sid) {
      setMessages([]);
      return;
    }
    setClearing(true);
    try {
      await api.clearSession(sid);
    } catch (err) {
      alert(err.message);
      setClearing(false);
      return;
    }
    if (activeIdRef.current !== docId || sessionRef.current !== sid) {
      setClearing(false);
      return;
    }
    const nextSid = newSessionId();
    if (docId) {
      const map = readSessionMap();
      map[docId] = nextSid;
      writeSessionMap(map);
    }
    setSessionId(nextSid);
    sessionRef.current = nextSid;
    setMessages([]);
    setSending(false);
    setClearing(false);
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
    historyLoading, clearing,
  };

  return (
    <div className="app">
      <Sidebar
        page={page}
        onNavigate={goto}
        health={health}
        open={menuOpen}
        documents={documents}
        activeDoc={activeDoc}
        onSelectDocument={selectDocument}
        onNewConversation={clearConversation}
        onUploadDocument={() => goto("documents")}
        theme={theme}
        onThemeChange={setTheme}
      />
      <div className="main">
        <header className="topbar">
          <button className="icon-btn" aria-label="Toggle menu" onClick={() => setMenuOpen((o) => !o)}>
            <span aria-hidden="true">☰</span>
          </button>
          <div className="topbar-title">
            <span>Document assistant</span>
            <strong>{activeDoc?.name || "Select a document"}</strong>
          </div>
          {activeDoc && <span className={"topbar-status " + activeDoc.status}>{activeDoc.status}</span>}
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
