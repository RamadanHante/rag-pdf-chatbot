import { useCallback, useEffect, useRef, useState } from "react";
import Sidebar from "./components/Sidebar.jsx";
import ChatPage from "./pages/ChatPage.jsx";
import CoderPage from "./pages/CoderPage.jsx";
import QuizPage from "./pages/QuizPage.jsx";
import DocumentsPage from "./pages/DocumentsPage.jsx";
import SettingsPage from "./pages/SettingsPage.jsx";
import AboutPage from "./pages/AboutPage.jsx";
import ByoksPage from "./pages/ByoksPage.jsx";
import AccountMenu from "./components/AccountMenu.jsx";
import { useAuth } from "./auth/AuthContext.jsx";
import {
  recoverGuestSession,
  subscribeGuestSessionRecovery,
} from "./guestApiSession.js";
import * as api from "./api.js";
import {
  readAgentConversations,
  writeAgentConversations,
} from "./agentConversationStorage.js";
import {
  advanceColorCycle,
  createDefaultAppearanceSettings,
  createDefaultModeAppearance,
  DARK_COLOR_PALETTE,
  getColorTransition,
  getNextBackgroundImage,
  LIGHT_COLOR_PALETTE,
  readAppearanceSettings,
  sanitizeAppearanceSettings,
  updateModeAppearance,
  writeAppearanceSettings,
} from "./appearanceSettings.js";
import {
  loadAccountPreferences,
  saveAccountPreferences,
} from "./services/accountData.js";
import {
  darkBackgroundImages,
  lightBackgroundImages,
} from "virtual:documind-background-images";

const newSessionId = () => {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto?.getRandomValues
    ? globalThis.crypto.getRandomValues(new Uint8Array(16))
    : Uint8Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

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
  const {
    initializing: authInitializing,
    restoreFailed,
    guestModeOverride,
    user,
  } = useAuth();

  const [hydratedUserId, setHydratedUserId] = useState(null);
  const [preferencesReadyUserId, setPreferencesReadyUserId] = useState(null);
  const [page, setPage] = useState("chat");
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [isMobileLayout, setIsMobileLayout] = useState(false);
  const [health, setHealth] = useState(null);
  const [documents, setDocuments] = useState([]);
  const [activeId, setActiveId] = useState(read("activeDocId", ""));
  const [uploads, setUploads] = useState([]);
  const [guestRecoveryRequired, setGuestRecoveryRequired] = useState(false);
  const [accountSyncError, setAccountSyncError] = useState("");
  const [messages, setMessages] = useState([]);
  const [accountChatSessions, setAccountChatSessions] = useState({});
  const [accountAgentSessions, setAccountAgentSessions] = useState({});
  const [chatMode, setChatMode] = useState("normal");
  const [agentMessagesByScope, setAgentMessagesByScope] = useState(
    readAgentConversations
  );
  const [appearance, setAppearance] = useState(readAppearanceSettings);
  const [sessionId, setSessionId] = useState(
    () => readSessionMap()[read("activeDocId", "")] || ""
  );
  const [topK, setTopK] = useState(Number(read("topK", "0")) || 0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [theme, setTheme] = useState(readTheme);

  const chatModeRef = useRef(chatMode);
  chatModeRef.current = chatMode;

  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  const accountIdRef = useRef(user?.id || null);
  accountIdRef.current = user?.id || null;

  const chatRequestsRef = useRef(new Set());
  const agentRequestsRef = useRef(new Set());
  const agentRequestRef = useRef(0);
  const agentHistoryRequestRef = useRef(0);
  const historyRequestRef = useRef(0);
  const historyLoadKeyRef = useRef("");
  const preferenceSaveQueueRef = useRef(Promise.resolve());
  const modeSyncRef = useRef({ active: false, userId: null });
  const guestRecoveryAttemptedRef = useRef(false);

  useEffect(() => {
    if (authInitializing) return;

    const nextUserId = user?.id || null;
    if (hydratedUserId === nextUserId) return;

    if (
      modeSyncRef.current.active &&
      modeSyncRef.current.userId === nextUserId
    ) return;

    modeSyncRef.current = { active: true, userId: nextUserId };

    let cancelled = false;

    setDocuments([]);
    setAccountSyncError("");
    setPreferencesReadyUserId(null);
    setAccountChatSessions({});
    setAccountAgentSessions({});
    setAgentMessagesByScope(nextUserId ? {} : readAgentConversations());

    const guestDocumentId = nextUserId ? "" : read("activeDocId", "");
    setActiveId(guestDocumentId);
    activeIdRef.current = guestDocumentId;

    const guestSessionId = guestDocumentId
      ? readSessionMap()[guestDocumentId] || ""
      : "";

    setSessionId(guestSessionId);
    sessionRef.current = guestSessionId;

    setUploads([]);
    setMessages([]);

    historyRequestRef.current++;
    agentRequestRef.current++;
    historyLoadKeyRef.current = "";

    setSending(false);
    setHistoryLoading(false);
    setClearing(false);

    if (nextUserId) {
      setTheme("dark");
      setAppearance(createDefaultAppearanceSettings());
      setTopK(0);

      loadAccountPreferences(nextUserId)
        .then((preferences) => {
          if (cancelled) return;

          setTheme(preferences.theme);
          setAppearance(sanitizeAppearanceSettings(preferences.appearance));
          setTopK(preferences.topK);
          setPreferencesReadyUserId(nextUserId);
        })
        .catch((error) => {
          if (!cancelled) {
            setAccountSyncError(
              error.message || "Account preferences could not be restored."
            );
          }
        })
        .finally(() => {
          if (!cancelled) {
            modeSyncRef.current = { active: false, userId: null };
            setHydratedUserId(nextUserId);
          }
        });
    } else {
      setTheme(readTheme());
      setAppearance(readAppearanceSettings());
      setTopK(Number(read("topK", "0")) || 0);

      modeSyncRef.current = { active: false, userId: null };
      setHydratedUserId(null);
    }

    return () => {
      cancelled = true;
    };
  }, [authInitializing, hydratedUserId, user?.id]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);

    if (!user && hydratedUserId === null) {
      write("theme", theme);
    }
  }, [hydratedUserId, theme, user]);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 760px)");

    const updateLayout = () => setIsMobileLayout(mediaQuery.matches);

    updateLayout();
    mediaQuery.addEventListener("change", updateLayout);

    return () => mediaQuery.removeEventListener("change", updateLayout);
  }, []);

  useEffect(() => {
    if (!user && hydratedUserId === null) {
      writeAgentConversations(agentMessagesByScope);
    }
  }, [agentMessagesByScope, hydratedUserId, user]);

  useEffect(() => {
    if (!user && hydratedUserId === null) {
      writeAppearanceSettings(appearance);
    }
  }, [appearance, hydratedUserId, user]);

  useEffect(() => {
    if (
      !user?.id ||
      hydratedUserId !== user.id ||
      preferencesReadyUserId !== user.id
    ) return;

    let cancelled = false;
    const userId = user.id;
    const snapshot = { theme, appearance, topK };

    const timer = setTimeout(() => {
      preferenceSaveQueueRef.current = preferenceSaveQueueRef.current
        .catch(() => {})
        .then(async () => {
          if (cancelled || user?.id !== userId) return;
          await saveAccountPreferences(snapshot, userId);
        })
        .catch((error) => {
          if (!cancelled) {
            setAccountSyncError(
              error.message || "Account preferences could not be synchronized."
            );
          }
        });
    }, 500);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [appearance, hydratedUserId, preferencesReadyUserId, theme, topK, user?.id]);

  // ---- health ----
  useEffect(() => {
    let stop = false;

    const check = () =>
      api
        .getHealth()
        .then((h) => !stop && setHealth(h))
        .catch(() => !stop && setHealth(false));

    check();

    const t = setInterval(check, 15000);

    return () => {
      stop = true;
      clearInterval(t);
    };
  }, []);

  // ---- documents (poll while anything is processing) ----
  const refresh = useCallback(async () => {
    const expectedAccountId = user?.id || null;

    try {
      const nextDocuments = await api.listDocuments(
        expectedAccountId || undefined
      );

      if (accountIdRef.current !== expectedAccountId) return false;

      setDocuments(nextDocuments);
      return true;
    } catch (error) {
      if (expectedAccountId && accountIdRef.current === expectedAccountId) {
        setAccountSyncError(
          error.message || "Account documents could not be synchronized."
        );
      }

      return false;
    }
  }, [user?.id]);

  useEffect(() => {
    if (
      !authInitializing &&
      (!user || guestModeOverride || hydratedUserId === user.id)
    ) {
      refresh();
    }
  }, [authInitializing, guestModeOverride, hydratedUserId, refresh, user?.id]);

  useEffect(
    () => subscribeGuestSessionRecovery(setGuestRecoveryRequired),
    []
  );

  const recoverGuestDataSession = useCallback(async () => {
    guestRecoveryAttemptedRef.current = true;

    try {
      await recoverGuestSession();

      const refreshed = await refresh();

      if (!refreshed) {
        throw new Error(
          "The new Guest session could not be verified. Browser-local data was not deleted."
        );
      }

      guestRecoveryAttemptedRef.current = false;
    } catch {
      // Recovery continues silently; no Guest warning is displayed.
    }
  }, [refresh]);

  useEffect(() => {
    if (
      !guestRecoveryRequired ||
      (user && !guestModeOverride) ||
      guestRecoveryAttemptedRef.current
    ) return;

    guestRecoveryAttemptedRef.current = true;
    void recoverGuestDataSession();
  }, [
    guestModeOverride,
    guestRecoveryRequired,
    recoverGuestDataSession,
    user,
  ]);

  const retryAccountSynchronization = async () => {
    if (!user?.id) return;

    const expectedAccountId = user.id;

    try {
      const [nextDocuments, preferences] = await Promise.all([
        api.listDocuments(expectedAccountId),
        loadAccountPreferences(expectedAccountId),
      ]);

      if (accountIdRef.current !== expectedAccountId) return;

      setDocuments(nextDocuments);
      setTheme(preferences.theme);
      setAppearance(sanitizeAppearanceSettings(preferences.appearance));
      setTopK(preferences.topK);
      setPreferencesReadyUserId(expectedAccountId);
      setAccountSyncError("");
    } catch (error) {
      if (accountIdRef.current === expectedAccountId) {
        setAccountSyncError(
          error.message || "Account synchronization failed."
        );
      }
    }
  };

  const retryAccountDocument = async (document) => {
    const expectedAccountId = user?.id || null;

    try {
      await api.retryDocument(
        document.id,
        expectedAccountId || undefined
      );

      if (accountIdRef.current === expectedAccountId) {
        await refresh();
      }
    } catch (error) {
      if (accountIdRef.current === expectedAccountId) {
        alert(error.message || "Document processing could not be retried.");
      }
    }
  };

  const anyProcessing = documents.some(
    (d) => d.status === "processing" || d.status === "uploading"
  );

  useEffect(() => {
    if (!anyProcessing) return;

    const t = setInterval(refresh, 1500);

    return () => clearInterval(t);
  }, [anyProcessing, refresh]);

  // Drop an active id that no longer exists.
  useEffect(() => {
    if (
      activeId &&
      documents.length &&
      !documents.some((d) => d.id === activeId)
    ) {
      if (user) {
        setAccountChatSessions((previous) => {
          const next = { ...previous };
          delete next[activeId];
          return next;
        });
      } else {
        const map = readSessionMap();
        delete map[activeId];
        writeSessionMap(map);
      }

      setActiveId("");
      activeIdRef.current = "";

      if (!user) write("activeDocId", "");

      setSessionId("");
      setMessages([]);

      historyRequestRef.current++;
      agentRequestRef.current++;

      setSending(false);
    }

    if (documents.length) {
      const ids = new Set(documents.map((d) => d.id));

      if (!user) {
        const map = readSessionMap();
        let changed = false;

        Object.keys(map).forEach((id) => {
          if (!ids.has(id)) {
            delete map[id];
            changed = true;
          }
        });

        if (changed) writeSessionMap(map);
      } else {
        setAccountChatSessions((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(([id]) => ids.has(id))
          )
        );

        setAccountAgentSessions((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(
              ([id]) => id === GENERAL_AGENT_SCOPE || ids.has(id)
            )
          )
        );
      }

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
    }
  }, [documents, activeId, user]);

  const activeDoc = documents.find((d) => d.id === activeId) || null;

  const agentScopeKey =
    activeDoc?.status === "ready" ? activeDoc.id : GENERAL_AGENT_SCOPE;

  const agentMessages = agentMessagesByScope[agentScopeKey] || [];

  const visibleMessages =
    chatMode === "agent" ? agentMessages : messages;

  // Restore one persisted session per document on startup and document switching.
  useEffect(() => {
    if (!activeId || !activeDoc) return;

    const loadKey = `${activeId}:${activeDoc.status}:${user ? "" : activeDoc.progress}`;

    if (historyLoadKeyRef.current === loadKey) return;

    historyLoadKeyRef.current = loadKey;

    if (user) {
      const requestId = ++historyRequestRef.current;

      setHistoryLoading(true);
      setMessages([]);

      api
        .getAccountChatConversation(activeId, user.id)
        .then((session) => {
          if (
            requestId !== historyRequestRef.current ||
            activeIdRef.current !== activeId
          ) return;

          const sid = session.session_id || newSessionId();

          setAccountChatSessions((previous) => ({
            ...previous,
            [activeId]: sid,
          }));

          setSessionId(sid);
          sessionRef.current = sid;

          setMessages(
            (session.messages || []).map((message) =>
              message.role === "assistant"
                ? {
                    role: "assistant",
                    text: message.content,
                    sources: message.sources || [],
                  }
                : { role: "user", text: message.content }
            )
          );
        })
        .catch((error) => {
          if (
            requestId !== historyRequestRef.current ||
            activeIdRef.current !== activeId
          ) return;

          setAccountSyncError(
            error.message || "Account conversation could not be restored."
          );

          setMessages([
            {
              role: "notice",
              text: "Account conversation could not be restored. Your account data was not replaced with guest data.",
            },
          ]);
        })
        .finally(() => {
          if (
            requestId === historyRequestRef.current &&
            activeIdRef.current === activeId
          ) {
            setHistoryLoading(false);
          }
        });

      return;
    }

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

    api
      .getSessionHistory(sid, activeId)
      .then((session) => {
        if (
          requestId !== historyRequestRef.current ||
          activeIdRef.current !== activeId
        ) return;

        setMessages(
          (session.messages || []).map((m) =>
            m.role === "assistant"
              ? {
                  role: "assistant",
                  text: m.content,
                  sources: m.sources || [],
                }
              : { role: "user", text: m.content }
          )
        );
      })
      .catch((err) => {
        if (
          requestId !== historyRequestRef.current ||
          activeIdRef.current !== activeId
        ) return;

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
          setMessages([
            {
              role: "notice",
              text: "Could not load the saved conversation. You can still ask a new question.",
            },
          ]);
        }
      })
      .finally(() => {
        if (
          requestId === historyRequestRef.current &&
          activeIdRef.current === activeId
        ) {
          setHistoryLoading(false);
        }
      });
  }, [activeId, activeDoc, user?.id]);

  useEffect(() => {
    if (!user?.id || hydratedUserId !== user.id || chatMode !== "agent") return;

    const scope =
      activeDoc?.status === "ready"
        ? activeDoc.id
        : GENERAL_AGENT_SCOPE;

    const documentId =
      scope === GENERAL_AGENT_SCOPE ? null : scope;

    const requestId = ++agentHistoryRequestRef.current;

    api
      .getAgentSession(documentId, user.id)
      .then((session) => {
        if (requestId !== agentHistoryRequestRef.current) return;

        setAccountAgentSessions((previous) => {
          const next = { ...previous };

          if (session.session_id) next[scope] = session.session_id;
          else delete next[scope];

          return next;
        });

        setAgentMessagesByScope((previous) => ({
          ...previous,
          [scope]: (session.messages || []).map((message) =>
            message.role === "assistant"
              ? {
                  role: "assistant",
                  text: message.content,
                  sources: message.sources || [],
                }
              : { role: "user", text: message.content }
          ),
        }));
      })
      .catch((error) => {
        if (requestId === agentHistoryRequestRef.current) {
          setAccountSyncError(
            error.message || "Agent conversation could not be restored."
          );
        }
      });

    return () => {
      agentHistoryRequestRef.current++;
    };
  }, [activeDoc?.id, activeDoc?.status, chatMode, hydratedUserId, user?.id]);

  // ---- active document switching (UC-03) ----
  const selectDocument = useCallback(
    (doc) => {
      if (!doc || doc.id === activeId) return;

      historyRequestRef.current++;
      agentRequestRef.current++;
      historyLoadKeyRef.current = "";

      setActiveId(doc.id);
      activeIdRef.current = doc.id;

      if (!user) write("activeDocId", doc.id);

      let sid;

      if (user) {
        sid = accountChatSessions[doc.id] || newSessionId();

        setAccountChatSessions((previous) => ({
          ...previous,
          [doc.id]: sid,
        }));
      } else {
        const map = readSessionMap();

        sid = map[doc.id] || newSessionId();
        map[doc.id] = sid;

        writeSessionMap(map);
      }

      setSessionId(sid);
      sessionRef.current = sid;

      setMessages([]);
      setHistoryLoading(true);
      setSending(false);
      setClearing(false);
    },
    [activeId, accountChatSessions, user]
  );

  // ---- upload (FR-01, FR-07) ----
  const uploadFile = useCallback(
    async (file, replaceId) => {
      const expectedAccountId = user?.id || null;
      const tempId = "up-" + Date.now() + Math.random();

      const patch = (p) => {
        if (accountIdRef.current !== expectedAccountId) return;

        setUploads((u) =>
          u.map((x) => (x.id === tempId ? { ...x, ...p } : x))
        );
      };

      setUploads((u) => [
        ...u,
        {
          id: tempId,
          name: file.name,
          progress: expectedAccountId ? null : 0,
          error: null,
        },
      ]);

      try {
        const doc = await api.uploadDocument(
          file,
          (progress) => patch({ progress }),
          expectedAccountId || undefined
        );

        if (accountIdRef.current !== expectedAccountId) return;

        setUploads((u) => u.filter((x) => x.id !== tempId));

        if (replaceId) {
          await api
            .deleteDocument(replaceId, expectedAccountId || undefined)
            .catch(() => {});

          if (accountIdRef.current !== expectedAccountId) return;

          if (user) {
            setAccountChatSessions((previous) => {
              const next = { ...previous };
              delete next[replaceId];
              return next;
            });

            setAccountAgentSessions((previous) => {
              const next = { ...previous };
              delete next[replaceId];
              return next;
            });
          } else {
            const map = readSessionMap();
            delete map[replaceId];
            writeSessionMap(map);
          }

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
        if (accountIdRef.current === expectedAccountId) {
          patch({ error: err.message });
        }
      }
    },
    [refresh, selectDocument, user]
  );

  const dismissUpload = (id) =>
    setUploads((u) => u.filter((x) => x.id !== id));

  // ---- removal (UC-04) ----
  const removeDocument = useCallback(
    async (doc) => {
      if (
        !window.confirm(
          `Remove “${doc.name}”? Its searchable data will be deleted.`
        )
      ) return;

      const expectedAccountId = user?.id || null;

      try {
        await api.deleteDocument(
          doc.id,
          expectedAccountId || undefined
        );
      } catch (err) {
        if (accountIdRef.current === expectedAccountId) {
          alert(err.message);
        }

        return;
      }

      if (accountIdRef.current !== expectedAccountId) return;

      if (user) {
        setAccountChatSessions((previous) => {
          const next = { ...previous };
          delete next[doc.id];
          return next;
        });

        setAccountAgentSessions((previous) => {
          const next = { ...previous };
          delete next[doc.id];
          return next;
        });
      } else {
        const map = readSessionMap();
        delete map[doc.id];
        writeSessionMap(map);
      }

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

        if (!user) write("activeDocId", "");

        setSessionId("");
        sessionRef.current = "";

        setMessages([]);
        setSending(false);
      }

      await refresh();
    },
    [activeId, refresh, user]
  );

  // ---- chat (FR-08, FR-14, FR-15) ----
  const [sending, setSending] = useState(false);

  const ask = useCallback(
    async (question, isRetry = false, retryRequestId = null) => {
      if (sending) return;

      const requestMode = chatMode;
      const readyDoc =
        activeDoc?.status === "ready" ? activeDoc : null;

      if (requestMode === "normal" && !readyDoc) return;

      const docId = readyDoc?.id || "";
      const requestActiveId = activeIdRef.current;
      const requestSessionId = sessionRef.current;

      const agentDocumentId =
        requestMode === "agent" ? readyDoc?.id || null : null;

      const scopeKey = agentDocumentId || GENERAL_AGENT_SCOPE;

      const requests =
        requestMode === "normal"
          ? chatRequestsRef.current
          : agentRequestsRef.current;

      const requestKey =
        requestMode === "normal"
          ? `${docId}:${requestSessionId}`
          : scopeKey;

      if (requests.has(requestKey)) return;

      requests.add(requestKey);

      const requestId = retryRequestId || newSessionId();

      const historyRequestId =
        requestMode === "normal"
          ? ++historyRequestRef.current
          : null;

      const agentRequestId =
        requestMode === "agent"
          ? ++agentRequestRef.current
          : null;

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
        if (restoreFailed && !guestModeOverride && !user) {
          return false;
        }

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
        requestMode === "agent"
          ? agentMessagesByScope[scopeKey] || []
          : [];

      updateConversation((m) => {
        let base = m.filter((x) => !x.retry);

        if (isRetry) {
          const last = base.map((x) => x.role).lastIndexOf("user");

          if (last >= 0) {
            base = base.filter((_, i) => i !== last);
          }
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
                agentDocumentId,
                user ? accountAgentSessions[scopeKey] || null : null,
                requestId,
                Boolean(user)
              );

        const res = await api.sendMessage(
          requestMode,
          payload,
          user?.id
        );

        if (!isCurrentRequest()) return;

        if (user && res.session_id) {
          if (requestMode === "normal") {
            setAccountChatSessions((previous) => ({
              ...previous,
              [docId]: res.session_id,
            }));
          } else {
            setAccountAgentSessions((previous) => ({
              ...previous,
              [scopeKey]: res.session_id,
            }));
          }
        }

        updateConversation((m) => [
          ...m,
          {
            role: "assistant",
            text: res.answer,
            sources: res.sources || [],
          },
        ]);
      } catch (err) {
        if (!isCurrentRequest()) return;

        updateConversation((m) => [
          ...m,
          { role: "error", text: err.message, retry: question, requestId },
        ]);
      } finally {
        requests.delete(requestKey);

        if (isCurrentRequest()) {
          setSending(false);
        }
      }
    },
    [
      accountAgentSessions,
      activeDoc,
      agentMessagesByScope,
      chatMode,
      sending,
      topK,
      user,
    ]
  );

  const clearConversation = useCallback(async () => {
    const expectedAccountId = user?.id || null;

    if (chatMode === "agent") {
      agentRequestRef.current++;
      setSending(false);

      if (user) {
        const agentSessionId = accountAgentSessions[agentScopeKey];

        if (agentSessionId) {
          setClearing(true);

          try {
            await api.clearAgentSession(agentSessionId, user.id);
          } catch (error) {
            if (accountIdRef.current !== expectedAccountId) return;

            alert(error.message);
            setClearing(false);

            return;
          }

          if (accountIdRef.current !== expectedAccountId) return;

          setAccountAgentSessions((previous) => {
            const next = { ...previous };
            delete next[agentScopeKey];
            return next;
          });

          setClearing(false);
        }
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
      await api.clearSession(sid, user?.id);
    } catch (err) {
      if (accountIdRef.current !== expectedAccountId) return;

      alert(err.message);
      setClearing(false);

      return;
    }

    if (
      accountIdRef.current !== expectedAccountId ||
      activeIdRef.current !== docId ||
      sessionRef.current !== sid
    ) {
      setClearing(false);
      return;
    }

    const nextSid = newSessionId();

    if (docId) {
      if (user) {
        setAccountChatSessions((previous) => ({
          ...previous,
          [docId]: nextSid,
        }));
      } else {
        const map = readSessionMap();
        map[docId] = nextSid;
        writeSessionMap(map);
      }
    }

    setSessionId(nextSid);
    sessionRef.current = nextSid;

    setMessages([]);
    setSending(false);
    setClearing(false);
  }, [accountAgentSessions, agentScopeKey, chatMode, user]);

  const changeChatMode = useCallback(
    (mode) => {
      if (
        (mode === "normal" || mode === "agent") &&
        mode !== chatMode
      ) {
        setChatMode(mode);
      }
    },
    [chatMode]
  );

  const updateTopK = (v) => {
    setTopK(v);

    if (!user && hydratedUserId === null) {
      write("topK", String(v));
    }
  };

  const nextBackground = (mode) => {
    const images =
      mode === "dark" ? darkBackgroundImages : lightBackgroundImages;

    setAppearance((previous) => {
      const current =
        previous[mode] || createDefaultModeAppearance();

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
    const palette =
      mode === "dark" ? DARK_COLOR_PALETTE : LIGHT_COLOR_PALETTE;

    setAppearance((previous) => {
      const current =
        previous[mode] || createDefaultModeAppearance();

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
      updateModeAppearance(
        previous,
        mode,
        createDefaultModeAppearance()
      )
    );
  };

  const activeAppearance = appearance[theme];

  const activeImages =
    theme === "dark" ? darkBackgroundImages : lightBackgroundImages;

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

  const toggleSidebar = () => {
    if (isMobileLayout) {
      setMenuOpen((open) => !open);
    } else {
      setSidebarCollapsed((collapsed) => !collapsed);
    }
  };

  const toggleTheme = () => {
    setTheme((current) =>
      current === "dark" ? "light" : "dark"
    );
  };

  if (
    authInitializing ||
    hydratedUserId !== (user?.id || null)
  ) {
    return (
      <div className="app-startup" role="status">
        <span className="spinner" />
        <span>Restoring your DocuMind session…</span>
      </div>
    );
  }

  const shared = {
    documents,
    activeDoc,
    uploads,
    selectDocument,
    uploadFile,
    dismissUpload,
    removeDocument,
    historyLoading,
    clearing,
    retryDocument: retryAccountDocument,
    isAccount: Boolean(user),
  };

  return (
    <div
      className={
        "app" + (sidebarCollapsed ? " sidebar-collapsed" : "")
      }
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
      />

      <div className="main" style={mainStyle}>
        <header className="topbar">
          <button
            className="icon-btn"
            type="button"
            aria-label="Toggle navigation sidebar"
            aria-controls="app-sidebar"
            aria-expanded={
              isMobileLayout ? menuOpen : !sidebarCollapsed
            }
            onClick={toggleSidebar}
          >
            <span aria-hidden="true">☰</span>
          </button>

          <div className="topbar-title">
            <span>
              {page === "coder"
                ? "Code generator"
                : page === "byoks"
                  ? "Provider setup"
                  : "Document assistant"}
            </span>

            <strong>
              {page === "coder"
                ? "Coder"
                : page === "byoks"
                  ? "BYOKS"
                  : activeDoc?.name ||
                    (chatMode === "agent"
                      ? "General knowledge"
                      : "Select a document")}
            </strong>
          </div>

          {activeDoc && (
            <span className={"topbar-status " + activeDoc.status}>
              {activeDoc.status}
            </span>
          )}

          <button
            className="icon-btn theme-toggle"
            type="button"
            aria-label={
              theme === "dark"
                ? "Switch to light mode"
                : "Switch to dark mode"
            }
            title={
              theme === "dark"
                ? "Switch to light mode"
                : "Switch to dark mode"
            }
            onClick={toggleTheme}
          >
            <span aria-hidden="true">
              {theme === "dark" ? "☀" : "☾"}
            </span>
          </button>

          <AccountMenu />
        </header>

        <main className="content">
          {user && accountSyncError && (
            <div className="account-sync-notice" role="status">
              <div role="alert">
                <p>{accountSyncError}</p>

                <button
                  className="btn"
                  type="button"
                  onClick={retryAccountSynchronization}
                >
                  Retry account synchronization
                </button>
              </div>
            </div>
          )}

          {page === "chat" && (
            <ChatPage
              {...shared}
              messages={visibleMessages}
              sending={sending}
              historyLoading={
                chatMode === "normal" && historyLoading
              }
              mode={chatMode}
              onModeChange={changeChatMode}
              onAsk={ask}
              onClear={clearConversation}
              onGoDocuments={() => goto("documents")}
            />
          )}

          {page === "coder" && (
            <CoderPage
              key={`coder:${user?.id || "guest"}`}
              activeDocument={activeDoc}
              accountId={user?.id || null}
            />
          )}

          <div
            className="quiz-page-host"
            key={`quiz:${user?.id || "guest"}`}
            hidden={page !== "quiz"}
          >
            <QuizPage
              documents={documents}
              activeDoc={activeDoc}
              onSelectDocument={selectDocument}
              accountId={user?.id || null}
            />
          </div>

          {page === "documents" && (
            <DocumentsPage {...shared} />
          )}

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

          {page === "byoks" && <ByoksPage />}
        </main>
      </div>

      {menuOpen && (
        <div
          className="scrim"
          onClick={() => setMenuOpen(false)}
        />
      )}
    </div>
  );
}