import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api.js";
import QuizCard from "../components/QuizCard.jsx";
import QuizGenerator from "../components/QuizGenerator.jsx";
import {
  createQuizRecord,
  deleteQuiz,
  loadActiveQuizId,
  loadQuizzes,
  saveActiveQuizId,
  saveQuiz,
  updateQuizRecord,
} from "../services/quizStorage.js";

const STORAGE_WARNING =
  "Quiz history could not be saved. You can keep using this quiz, but changes may not survive a refresh.";

function quizOptionLabel(record) {
  const date = new Date(record.createdAt);
  const timestamp = Number.isNaN(date.getTime())
    ? ""
    : ` · ${date.toLocaleString()}`;
  return `${record.title}${timestamp}`;
}

export default function QuizPage({
  documents = [],
  activeDoc,
  onSelectDocument,
  accountId = null,
}) {
  const [quizzes, setQuizzes] = useState([]);
  const [activeQuizId, setActiveQuizId] = useState(null);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [settingsCollapsed, setSettingsCollapsed] = useState(false);
  const [quizLoading, setQuizLoading] = useState(false);
  const [quizError, setQuizError] = useState("");
  const [storageWarning, setStorageWarning] = useState("");
  const [headerVisible, setHeaderVisible] = useState(true);

  const pageRef = useRef(null);
  const lastScrollTopRef = useRef(0);
  const quizzesRef = useRef([]);
  const loadingRef = useRef(false);
  const retryRequestRef = useRef(null);
  const mountedRef = useRef(false);

  const replaceQuizzes = useCallback((records) => {
    quizzesRef.current = records;
    setQuizzes(records);
  }, []);

  // Detect scroll direction on the main page scroll container.
  useEffect(() => {
    const scrollContainer = pageRef.current?.closest(".content");
    if (!scrollContainer) return;

    lastScrollTopRef.current = scrollContainer.scrollTop;
    setHeaderVisible(scrollContainer.scrollTop <= 8);

    const handleScroll = () => {
      const currentScrollTop = scrollContainer.scrollTop;
      const previousScrollTop = lastScrollTopRef.current;

      if (currentScrollTop <= 8) {
        setHeaderVisible(true);
      } else if (currentScrollTop > previousScrollTop + 2) {
        setHeaderVisible(false);
      } else if (currentScrollTop < previousScrollTop - 2) {
        setHeaderVisible(true);
      }

      lastScrollTopRef.current = currentScrollTop;
    };

    scrollContainer.addEventListener("scroll", handleScroll, {
      passive: true,
    });

    return () => {
      scrollContainer.removeEventListener("scroll", handleScroll);
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    const restoreLibrary = async () => {
      try {
        const [records, savedActiveId] = await Promise.all([
          loadQuizzes(accountId),
          loadActiveQuizId(accountId),
        ]);

        if (cancelled) return;

        const restoredQuizzes = Array.isArray(records) ? records : [];
        replaceQuizzes(restoredQuizzes);

        const restoredActiveId = restoredQuizzes.some(
          (record) => record.id === savedActiveId,
        )
          ? savedActiveId
          : restoredQuizzes[0]?.id || null;

        setActiveQuizId(restoredActiveId);
        setSettingsCollapsed(Boolean(restoredActiveId));

        if (restoredActiveId !== savedActiveId) {
          saveActiveQuizId(restoredActiveId, accountId).catch(() => {
            if (!cancelled) setStorageWarning(STORAGE_WARNING);
          });
        }
      } catch {
        if (!cancelled) setStorageWarning(STORAGE_WARNING);
      } finally {
        if (!cancelled) setLibraryLoading(false);
      }
    };

    void restoreLibrary();

    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, [accountId, replaceQuizzes]);

  const activeQuiz =
    quizzes.find((record) => record.id === activeQuizId) || null;

  const runQuiz = useCallback(async (request) => {
    if (loadingRef.current) return;

    if (
      request.payload.source === "selected_pdf" &&
      (!request.selectedDocumentId ||
        activeDoc?.status !== "ready" ||
        activeDoc.id !== request.selectedDocumentId)
    ) {
      setQuizError("Select the same ready PDF again before generating this quiz.");
      setSettingsCollapsed(false);
      return;
    }

    loadingRef.current = true;
    setQuizLoading(true);
    setQuizError("");
    setSettingsCollapsed(true);

    try {
      const quiz = await api.sendQuiz(
        request.payload,
        request.selectedDocumentId,
        accountId,
      );

      const record = createQuizRecord({
        quiz,
        topic: request.payload.topic,
        questionType: request.payload.question_type,
        questionCount: request.payload.question_count,
        difficulty: request.payload.difficulty,
        feedbackMode: request.feedbackMode,
      });

      let storageFailed = false;

      try {
        await saveQuiz(record, accountId);
        await saveActiveQuizId(record.id, accountId);
      } catch {
        storageFailed = true;
      }

      if (mountedRef.current) {
        replaceQuizzes([
          record,
          ...quizzesRef.current.filter((item) => item.id !== record.id),
        ]);
        setActiveQuizId(record.id);
        setStorageWarning(storageFailed ? STORAGE_WARNING : "");
      }
    } catch (error) {
      if (mountedRef.current) {
        setQuizError(error.message || "Quiz generation failed. Please try again.");
        setSettingsCollapsed(false);
      }
    } finally {
      loadingRef.current = false;
      if (mountedRef.current) setQuizLoading(false);
    }
  }, [accountId, activeDoc, replaceQuizzes]);

  const generateQuiz = useCallback((payload, feedbackMode) => {
    const selectedDocumentId =
      payload.source === "selected_pdf" && activeDoc?.status === "ready"
        ? activeDoc.id
        : null;

    const request = { payload, selectedDocumentId, feedbackMode };
    retryRequestRef.current = request;
    void runQuiz(request);
  }, [activeDoc, runQuiz]);

  const retryQuiz = useCallback(() => {
    const request = retryRequestRef.current;
    if (request) void runQuiz(request);
  }, [runQuiz]);

  const selectQuiz = (event) => {
    const id = event.target.value || null;
    setActiveQuizId(id);
    setSettingsCollapsed(Boolean(id));
    setQuizError("");

    saveActiveQuizId(id, accountId).catch(() => {
      setStorageWarning(STORAGE_WARNING);
    });
  };

  const startNewQuiz = () => {
    setActiveQuizId(null);
    setSettingsCollapsed(false);
    setQuizError("");

    saveActiveQuizId(null, accountId).catch(() => {
      setStorageWarning(STORAGE_WARNING);
    });
  };

  const handleQuizStateChange = useCallback((id, state) => {
    const current = quizzesRef.current.find((record) => record.id === id);
    if (!current) return;

    const updated = updateQuizRecord(current, state);

    replaceQuizzes(
      quizzesRef.current.map((record) =>
        record.id === id ? updated : record,
      ),
    );

    saveQuiz(updated, accountId).catch(() => {
      if (mountedRef.current) setStorageWarning(STORAGE_WARNING);
    });
  }, [accountId, replaceQuizzes]);

  const removeActiveQuiz = async () => {
    if (!activeQuiz) return;

    try {
      await deleteQuiz(activeQuiz.id, accountId);
    } catch {
      setStorageWarning(STORAGE_WARNING);
      return;
    }

    const remaining = quizzesRef.current.filter(
      (record) => record.id !== activeQuiz.id,
    );
    const nextActiveId = remaining[0]?.id || null;

    replaceQuizzes(remaining);
    setActiveQuizId(nextActiveId);
    setSettingsCollapsed(Boolean(nextActiveId));
    setQuizError("");

    saveActiveQuizId(nextActiveId, accountId).catch(() => {
      setStorageWarning(STORAGE_WARNING);
    });
  };

  return (
    <div className="quiz-page" ref={pageRef}>
      <header
        className={`quiz-page-header${headerVisible ? "" : " quiz-page-header-hidden"}`}
      >
        <div className="quiz-page-heading">
          <span className="eyebrow">DocuMind</span>
          <h1>Quiz library</h1>
          <p className="muted small">
            Generate quizzes and return to your saved progress any time.
          </p>
        </div>

        <div className="quiz-library-controls">
          <label className="quiz-library-select">
            Saved quizzes
            <select
              aria-label="Saved quizzes"
              value={activeQuizId || ""}
              onChange={selectQuiz}
              disabled={libraryLoading}
            >
              <option value="">New quiz</option>
              {quizzes.map((record) => (
                <option key={record.id} value={record.id}>
                  {quizOptionLabel(record)}
                </option>
              ))}
            </select>
          </label>

          <button className="btn" type="button" onClick={startNewQuiz}>
            New quiz
          </button>

          <button
            className="btn"
            type="button"
            aria-expanded={!settingsCollapsed}
            aria-controls="quiz-page-generator"
            onClick={() => setSettingsCollapsed((collapsed) => !collapsed)}
          >
            {settingsCollapsed ? "Quiz settings" : "Hide settings"}
          </button>

          <button
            className="btn danger"
            type="button"
            onClick={removeActiveQuiz}
            disabled={!activeQuiz || quizLoading}
          >
            Delete quiz
          </button>
        </div>
      </header>

      {storageWarning && (
        <p className="quiz-storage-warning" role="status">
          {storageWarning}
        </p>
      )}

      <section className="quiz-page-workspace" aria-label="Quiz workspace">
        <div
          id="quiz-page-generator"
          className="quiz-generator-panel"
          hidden={settingsCollapsed}
        >
          <QuizGenerator
            activeDoc={activeDoc}
            documents={documents}
            onSelectDocument={onSelectDocument}
            loading={quizLoading}
            error={quizError}
            onGenerate={generateQuiz}
            onRetry={retryQuiz}
          />
        </div>

        <div className="messages quiz-page-messages" aria-live="polite">
          {libraryLoading && (
            <div className="notice" role="status">
              <span className="spinner" /> Loading saved quizzes…
            </div>
          )}

          {quizLoading && (
            <div className="notice" role="status">
              <span className="spinner" /> Generating your quiz…
            </div>
          )}

          {activeQuiz ? (
            <div className="quiz-message">
              <QuizCard
                key={activeQuiz.id}
                quiz={activeQuiz.quiz}
                feedbackMode={activeQuiz.feedbackMode}
                initialState={activeQuiz.state}
                onStateChange={(state) =>
                  handleQuizStateChange(activeQuiz.id, state)
                }
              />
            </div>
          ) : !libraryLoading && !quizLoading ? (
            <div className="quiz-empty">
              <div className="empty-mark">QUIZ</div>
              <h2>Start a new quiz</h2>
              <p>
                Choose a topic or a ready PDF, then generate a quiz to begin.
              </p>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}