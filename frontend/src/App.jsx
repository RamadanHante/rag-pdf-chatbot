import { useCallback, useEffect, useRef, useState } from "react";
import Sidebar from "./components/Sidebar.jsx";
import ChatPage from "./pages/ChatPage.jsx";
import DocumentsPage from "./pages/DocumentsPage.jsx";
import SettingsPage from "./pages/SettingsPage.jsx";
import AboutPage from "./pages/AboutPage.jsx";
import * as api from "./api.js";
import {
  readAgentConversations,
  writeAgentConversations,
} from "./agentConversationStorage.js";
import {
  inspectQuizResponse,
  submitQuizState,
  updateQuizAnswer,
} from "./quizLogic.js";
import {
  isValidQuizPayload,
  readQuizStates,
  writeQuizStates,
} from "./quizStorage.js";
import {
  advanceColorCycle,
  createDefaultModeAppearance,
  DARK_COLOR_PALETTE,
  getColorTransition,
  getNextBackgroundImage,
  LIGHT_COLOR_PALETTE,
  readAppearanceSettings,
  updateModeAppearance,
  writeAppearanceSettings,
} from "./appearanceSettings.js";
import {
  darkBackgroundImages,
  lightBackgroundImages,
} from "virtual:documind-background-images";

const newSessionId = () =>
  (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
const GENERAL_AGENT_SCOPE = "__general__";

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
  const [chatMode, setChatMode] = useState("normal");
  const [agentMessagesByScope, setAgentMessagesByScope] = useState(
    readAgentConversations
  );
  const [quizStates, setQuizStates] = useState(readQuizStates);
  const [appearance, setAppearance] = useState(readAppearanceSettings);
  const [sessionId, setSessionId] = useState(() => readSessionMap()[read("activeDocId", "")] || "");
  const [topK, setTopK] = useState(Number(read("topK", "0")) || 0); // 0 = server default
  const [historyLoading, setHistoryLoading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [theme, setTheme] = useState(readTheme);
  const chatModeRef = useRef(chatMode);
  chatModeRef.current = chatMode;
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const chatRequestsRef = useRef(new Set());
  const agentRequestsRef = useRef(new Set());
  const agentRequestRef = useRef(0);
  const historyRequestRef = useRef(0);
  const historyLoadKeyRef = useRef("");

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    write("theme", theme);
  }, [theme]);

  useEffect(() => {
    writeAgentConversations(agentMessagesByScope);
  }, [agentMessagesByScope]);

  useEffect(() => {
    writeQuizStates(quizStates);
  }, [quizStates]);

  useEffect(() => {
    writeAppearanceSettings(appearance);
  }, [appearance]);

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
      activeIdRef.current = "";
      write("activeDocId", "");
      setSessionId("");
      setMessages([]);
      historyRequestRef.current++;
      agentRequestRef.current++;
      setSending(false);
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
      setAgentMessagesByScope((previous) => {
        const next = Object.fromEntries(
          Object.entries(previous).filter(
            ([id]) => id === GENERAL_AGENT_SCOPE || ids.has(id)
          )
        );
        return Object.keys(next).length === Object.keys(previous).length
          ? previous
          : next;
      });

      const retainedQuizIds = new Set(
        Object.entries(agentMessagesByScope)
          .filter(([id]) => id === GENERAL_AGENT_SCOPE || ids.has(id))
          .flatMap(([, conversation]) =>
            conversation
              .filter((message) => message.role === "quiz")
              .map((message) => message.quizId)
          )
      );
      setQuizStates((previous) => {
        const next = Object.fromEntries(
          Object.entries(previous).filter(([id]) => retainedQuizIds.has(id))
        );
        return Object.keys(next).length === Object.keys(previous).length
          ? previous
          : next;
      });
    }
  }, [documents, activeId, agentMessagesByScope]);

  const activeDoc = documents.find((d) => d.id === activeId) || null;
  const agentScopeKey =
    activeDoc?.status === "ready" ? activeDoc.id : GENERAL_AGENT_SCOPE;
  const agentMessages = agentMessagesByScope[agentScopeKey] || [];
  const visibleMessages = chatMode === "agent" ? agentMessages : messages;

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
      agentRequestRef.current++;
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
          setAgentMessagesByScope((previous) => {
            if (!previous[replaceId]) return previous;
            const next = { ...previous };
            delete next[replaceId];
            return next;
          });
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
      setAgentMessagesByScope((previous) => {
        if (!previous[doc.id]) return previous;
        const next = { ...previous };
        delete next[doc.id];
        return next;
      });
      if (doc.id === activeId) {
        historyRequestRef.current++;
        agentRequestRef.current++;
        setActiveId("");
        activeIdRef.current = "";
        write("activeDocId", "");
        setSessionId("");
        sessionRef.current = "";
        setMessages([]);
        setSending(false);
      }
      await refresh();
    },
    [activeId, refresh]
  );

  // ---- chat (FR-08, FR-14, FR-15) ----
  const [sending, setSending] = useState(false);
  const ask = useCallback(
    async (question, isRetry = false, retryRequestId = null) => {
      if (sending) return;
      const requestMode = chatMode;
      const readyDoc = activeDoc?.status === "ready" ? activeDoc : null;
      if (requestMode === "normal" && !readyDoc) return;

      const docId = readyDoc?.id || "";
      const requestActiveId = activeIdRef.current;
      const requestSessionId = sessionRef.current;
      const agentDocumentId = requestMode === "agent" ? readyDoc?.id || null : null;
      const scopeKey = agentDocumentId || GENERAL_AGENT_SCOPE;
      const requests =
        requestMode === "normal" ? chatRequestsRef.current : agentRequestsRef.current;
      const requestKey =
        requestMode === "normal"
          ? `${docId}:${requestSessionId}`
          : scopeKey;
      if (requests.has(requestKey)) return;
      requests.add(requestKey);
      const requestId = retryRequestId || newSessionId();
      const historyRequestId =
        requestMode === "normal" ? ++historyRequestRef.current : null;
      const agentRequestId =
        requestMode === "agent" ? ++agentRequestRef.current : null;
      if (requestMode === "normal") setHistoryLoading(false);
      setSending(true);

      const updateConversation = (updater) => {
        if (requestMode === "normal") {
          setMessages(updater);
        } else {
          setAgentMessagesByScope((previous) => ({
            ...previous,
            [scopeKey]: updater(previous[scopeKey] || []),
          }));
        }
      };
      const isCurrentRequest = () => {
        if (
          chatModeRef.current !== requestMode ||
          activeIdRef.current !== requestActiveId
        ) {
          return false;
        }
        return requestMode === "normal"
          ? historyRequestId === historyRequestRef.current &&
              sessionRef.current === requestSessionId
          : agentRequestId === agentRequestRef.current;
      };

      const priorConversation =
        requestMode === "agent" ? agentMessagesByScope[scopeKey] || [] : [];
      updateConversation((m) => {
        let base = m.filter((x) => !x.retry);
        if (isRetry) {
          const last = base.map((x) => x.role).lastIndexOf("user");
          if (last >= 0) base = base.filter((_, i) => i !== last);
        }
        return [...base, { role: "user", text: question }];
      });
      try {
        const payload =
          requestMode === "normal"
            ? {
                document_id: docId,
                question,
                session_id: requestSessionId,
                request_id: requestId,
                top_k: topK || undefined,
              }
            : api.createAgentPayload(
                question,
                priorConversation,
                agentDocumentId
              );
        const res = await api.sendMessage(requestMode, payload);
        if (!isCurrentRequest()) return;
        const quizResponse =
          requestMode === "agent"
            ? inspectQuizResponse(question, res, isValidQuizPayload)
            : { kind: "ordinary" };
        if (quizResponse.kind === "missing" || quizResponse.kind === "malformed") {
          updateConversation((m) => [
            ...m,
            {
              role: "error",
              text:
                quizResponse.kind === "missing"
                  ? "The server did not return an interactive quiz. Please retry; if it repeats, check the server logs."
                  : "The server returned an invalid quiz. No questions or answers were displayed; please retry.",
              retry: question,
              requestId,
            },
          ]);
          return;
        }
        const quizId =
          quizResponse.kind === "quiz" && typeof quizResponse.quiz.quiz_id === "string"
            ? quizResponse.quiz.quiz_id
            : null;
        if (quizId) {
          setQuizStates((previous) => ({
            ...previous,
            [quizId]: { quiz: quizResponse.quiz, answers: {}, submitted: false },
          }));
        }
        updateConversation((m) => [
          ...m,
          {
            role: "assistant",
            text: res.answer,
            sources: requestMode === "normal" ? res.sources : [],
          },
          ...(quizId ? [{ role: "quiz", quizId }] : []),
        ]);
      } catch (err) {
        if (!isCurrentRequest()) return;
        updateConversation((m) => [
          ...m,
          { role: "error", text: err.message, retry: question, requestId },
        ]);
      } finally {
        requests.delete(requestKey);
        if (isCurrentRequest()) setSending(false);
      }
    },
    [activeDoc, agentMessagesByScope, chatMode, sending, topK]
  );

  const updateQuizSelection = useCallback((quizId, questionId, choiceId) => {
    setQuizStates((previous) => {
      const state = previous[quizId];
      if (!state || state.submitted) return previous;
      return {
        ...previous,
        [quizId]: {
          ...state,
          answers: updateQuizAnswer(
            state.quiz,
            state.answers,
            questionId,
            choiceId
          ),
        },
      };
    });
  }, []);

  const submitQuiz = useCallback((quizId) => {
    setQuizStates((previous) => {
      const state = previous[quizId];
      const submitted = submitQuizState(state);
      return submitted === state
        ? previous
        : { ...previous, [quizId]: submitted };
    });
  }, []);

  const clearConversation = useCallback(async () => {
    if (chatMode === "agent") {
      agentRequestRef.current++;
      setSending(false);
      const quizIds = (agentMessagesByScope[agentScopeKey] || [])
        .filter((message) => message.role === "quiz")
        .map((message) => message.quizId);
      if (quizIds.length) {
        setQuizStates((previous) => {
          const next = { ...previous };
          quizIds.forEach((id) => delete next[id]);
          return next;
        });
      }
      setAgentMessagesByScope((previous) => ({
        ...previous,
        [agentScopeKey]: [],
      }));
      return;
    }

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
  }, [agentMessagesByScope, agentScopeKey, chatMode]);

  const changeChatMode = useCallback((mode) => {
    if (mode === "normal" || mode === "agent") setChatMode(mode);
  }, []);

  const updateTopK = (v) => {
    setTopK(v);
    write("topK", String(v));
  };

  const nextBackground = (mode) => {
    const images = mode === "dark" ? darkBackgroundImages : lightBackgroundImages;
    setAppearance((previous) => {
      const current = previous[mode] || createDefaultModeAppearance();
      const backgroundImage = getNextBackgroundImage(
        current.backgroundImage,
        images
      );
      return backgroundImage
        ? updateModeAppearance(previous, mode, { backgroundImage })
        : previous;
    });
  };

  const nextColor = (mode) => {
    const palette = mode === "dark" ? DARK_COLOR_PALETTE : LIGHT_COLOR_PALETTE;
    setAppearance((previous) => {
      const current = previous[mode] || createDefaultModeAppearance();
      return updateModeAppearance(previous, mode, {
        color: advanceColorCycle(
          current.color,
          palette.length,
          mode === "light" ? 1 : 0
        ),
      });
    });
  };

  const resetAppearance = (mode) => {
    setAppearance((previous) =>
      updateModeAppearance(previous, mode, createDefaultModeAppearance())
    );
  };

  const activeAppearance = appearance[theme];
  const activeImages = theme === "dark" ? darkBackgroundImages : lightBackgroundImages;
  const activeImage = activeImages.find(
    (image) => image.url === activeAppearance.backgroundImage
  );
  const activePalette =
    theme === "dark" ? DARK_COLOR_PALETTE : LIGHT_COLOR_PALETTE;
  const colorTransition = getColorTransition(
    activeAppearance.color,
    activePalette
  );
  const mainStyle = {
    ...(activeImage
      ? {
          backgroundImage: `url("${activeImage.url}")`,
          backgroundPosition: "center",
          backgroundSize: "cover",
          backgroundRepeat: "no-repeat",
        }
      : {}),
  };
  const appStyle = colorTransition
    ? { "--component-color": colorTransition.color }
    : undefined;

  const goto = (p) => {
    setPage(p);
    setMenuOpen(false);
  };

  const shared = {
    documents, activeDoc, uploads, selectDocument, uploadFile, dismissUpload, removeDocument,
    historyLoading, clearing,
  };

  return (
    <div
      className="app"
      data-component-color={colorTransition ? "custom" : undefined}
      style={appStyle}
    >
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
      <div className="main" style={mainStyle}>
        <header className="topbar">
          <button className="icon-btn" aria-label="Toggle menu" onClick={() => setMenuOpen((o) => !o)}>
            <span aria-hidden="true">☰</span>
          </button>
          <div className="topbar-title">
            <span>Document assistant</span>
            <strong>{activeDoc?.name || (chatMode === "agent" ? "General knowledge" : "Select a document")}</strong>
          </div>
          {activeDoc && <span className={"topbar-status " + activeDoc.status}>{activeDoc.status}</span>}
        </header>
        <main className="content">
          {page === "chat" && (
            <ChatPage
              {...shared}
              messages={visibleMessages}
              sending={sending}
              historyLoading={chatMode === "normal" && historyLoading}
              mode={chatMode}
              quizStates={quizStates}
              onQuizAnswerChange={updateQuizSelection}
              onQuizSubmit={submitQuiz}
              onModeChange={changeChatMode}
              onAsk={ask}
              onClear={clearConversation}
              onGoDocuments={() => goto("documents")}
            />
          )}
          {page === "documents" && <DocumentsPage {...shared} />}
          {page === "settings" && (
            <SettingsPage
              topK={topK}
              onTopK={updateTopK}
              onNextBackground={nextBackground}
              onNextColor={nextColor}
              onResetAppearance={resetAppearance}
            />
          )}
          {page === "about" && <AboutPage />}
        </main>
      </div>
      {menuOpen && <div className="scrim" onClick={() => setMenuOpen(false)} />}
    </div>
  );
}
