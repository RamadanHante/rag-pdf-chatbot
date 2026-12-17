import {
  createInitialQuizState,
  getQuizProgress,
  isQuestionAnswered,
} from "../quizLogic.js";
import {
  getAccountUserId,
  getOptionalAccountClient,
  throwIfSupabaseError,
} from "./accountData.js";

const DATABASE_NAME = "documind-quiz-library";
const DATABASE_VERSION = 1;
const QUIZ_STORE = "quizzes";
const METADATA_STORE = "metadata";
const ACTIVE_QUIZ_KEY = "activeQuizId";

export function sanitizeQuizState(quiz, state) {
  const answers = {};
  const submitted = {};
  const savedAnswers = state?.answers;
  const savedSubmissions = state?.submitted;

  for (const question of quiz.questions) {
    const answer = savedAnswers?.[question.id];
    if (isQuestionAnswered(question, answer)) {
      answers[question.id] = answer;
      if (savedSubmissions?.[question.id] === true) {
        submitted[question.id] = true;
      }
    }
  }

  return { answers, submitted };
}

function createQuizId() {
  const randomUUID = globalThis.crypto?.randomUUID;
  return typeof randomUUID === "function"
    ? randomUUID.call(globalThis.crypto)
    : `quiz-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function createQuizRecord({
  quiz,
  topic,
  questionType,
  questionCount,
  difficulty,
  feedbackMode,
}) {
  const createdAt = new Date().toISOString();
  return {
    id: createQuizId(),
    title: quiz.title,
    source: quiz.source,
    topic: topic || (quiz.source.type === "general" ? quiz.source.topic : ""),
    documentId: quiz.source.type === "selected_pdf" ? quiz.source.document_id : null,
    documentName: quiz.source.type === "selected_pdf" ? quiz.source.document_name : null,
    questionType,
    questionCount,
    difficulty,
    feedbackMode,
    quiz,
    state: createInitialQuizState(),
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
    completionStatus: "in_progress",
    score: null,
  };
}

export function updateQuizRecord(record, state) {
  const sanitizedState = sanitizeQuizState(record.quiz, state);
  const progress = getQuizProgress(record.quiz, sanitizedState);
  const completedAt = progress.complete
    ? record.completedAt || new Date().toISOString()
    : null;

  return {
    ...record,
    state: sanitizedState,
    updatedAt: new Date().toISOString(),
    completedAt,
    completionStatus: progress.complete ? "completed" : "in_progress",
    score: progress.complete
      ? {
          correct: progress.correct,
          total: progress.total,
          percentage: progress.percentage,
        }
      : null,
  };
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Quiz storage request failed."));
  });
}

function transactionResult(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error || new Error("Quiz storage transaction failed."));
    transaction.onabort = () =>
      reject(transaction.error || new Error("Quiz storage transaction was aborted."));
  });
}

export function createQuizStorage(indexedDBProvider = () => globalThis.indexedDB) {
  let databasePromise = null;

  const openDatabase = () => {
    if (databasePromise) return databasePromise;

    databasePromise = new Promise((resolve, reject) => {
      const indexedDB = indexedDBProvider();
      if (!indexedDB || typeof indexedDB.open !== "function") {
        reject(new Error("IndexedDB is not available in this browser."));
        return;
      }

      let request;
      try {
        request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      } catch (error) {
        reject(error);
        return;
      }

      let settled = false;
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(QUIZ_STORE)) {
          database.createObjectStore(QUIZ_STORE, { keyPath: "id" });
        }
        if (!database.objectStoreNames.contains(METADATA_STORE)) {
          database.createObjectStore(METADATA_STORE, { keyPath: "key" });
        }
      };
      request.onsuccess = () => {
        if (settled) {
          request.result.close();
          return;
        }
        settled = true;
        const database = request.result;
        database.onversionchange = () => {
          database.close();
          databasePromise = null;
        };
        resolve(database);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        reject(new Error("Could not open the quiz library."));
      };
      request.onblocked = () => {
        if (settled) return;
        settled = true;
        reject(new Error("The quiz library is blocked by another browser tab."));
      };
    }).catch((error) => {
      databasePromise = null;
      throw error;
    });

    return databasePromise;
  };

  const runRequest = async (storeName, mode, makeRequest) => {
    const database = await openDatabase();
    const transaction = database.transaction(storeName, mode);
    const completed = transactionResult(transaction);
    let request;
    try {
      request = makeRequest(transaction.objectStore(storeName));
    } catch (error) {
      transaction.abort();
      return Promise.all([Promise.reject(error), completed]).then(
        ([result]) => result,
      );
    }
    const [result] = await Promise.all([requestResult(request), completed]);
    return result;
  };

  return {
    async loadQuizzes() {
      const records = await runRequest(
        QUIZ_STORE,
        "readonly",
        (store) => store.getAll(),
      );
      return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    saveQuiz(record) {
      if (!record || typeof record.id !== "string" || !record.id) {
        return Promise.reject(new TypeError("A quiz record needs a stable ID."));
      }
      return runRequest(QUIZ_STORE, "readwrite", (store) => store.put(record));
    },
    deleteQuiz(id) {
      return runRequest(QUIZ_STORE, "readwrite", (store) => store.delete(id));
    },
    async loadActiveQuizId() {
      const record = await runRequest(
        METADATA_STORE,
        "readonly",
        (store) => store.get(ACTIVE_QUIZ_KEY),
      );
      return typeof record?.value === "string" ? record.value : null;
    },
    saveActiveQuizId(id) {
      return runRequest(METADATA_STORE, "readwrite", (store) =>
        store.put({ key: ACTIVE_QUIZ_KEY, value: id }),
      );
    },
  };
}

const quizStorage = createQuizStorage();

export async function loadQuizzes(expectedUserId) {
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return quizStorage.loadQuizzes();
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before quizzes could be loaded.");
  }
  const { data, error } = await client
    .from("account_quizzes")
    .select("payload")
    .eq("owner_id", ownerId)
    .order("updated_at", { ascending: false });
  throwIfSupabaseError(error, "load quizzes");
  return (data || []).map((row) => row.payload);
}

export function loadGuestQuizzes() {
  return quizStorage.loadQuizzes();
}

export function saveGuestQuiz(record) {
  return quizStorage.saveQuiz(record);
}

export async function saveQuiz(record, expectedUserId) {
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return quizStorage.saveQuiz(record);
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before the quiz could be imported.");
  }
  const { error } = await client.from("account_quizzes").upsert(
    {
      id: record.id,
      owner_id: ownerId,
      document_id: record.documentId || null,
      payload: record,
      updated_at: record.updatedAt || new Date().toISOString(),
    },
    { onConflict: "id" },
  );
  throwIfSupabaseError(error, "save quiz");
}

export async function deleteQuiz(id, expectedUserId) {
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return quizStorage.deleteQuiz(id);
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before the quiz could be deleted.");
  }
  const { error } = await client
    .from("account_quizzes")
    .delete()
    .eq("id", id)
    .eq("owner_id", ownerId);
  throwIfSupabaseError(error, "delete quiz");
}

export async function loadActiveQuizId(expectedUserId) {
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return quizStorage.loadActiveQuizId();
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before quiz selection could be loaded.");
  }
  const { data, error } = await client
    .from("account_preferences")
    .select("preferences")
    .eq("owner_id", ownerId)
    .maybeSingle();
  throwIfSupabaseError(error, "load quiz selection");
  const id = data?.preferences?.activeQuizId;
  return typeof id === "string" ? id : null;
}

export async function saveActiveQuizId(id, expectedUserId) {
  const client = await getOptionalAccountClient();
  if (!client) {
    if (expectedUserId) throw new Error("The signed-in account is unavailable.");
    return quizStorage.saveActiveQuizId(id);
  }
  const ownerId = await getAccountUserId(client);
  if (expectedUserId && ownerId !== expectedUserId) {
    throw new Error("The signed-in account changed before quiz selection could be saved.");
  }
  const { data, error: readError } = await client
    .from("account_preferences")
    .select("preferences")
    .eq("owner_id", ownerId)
    .maybeSingle();
  throwIfSupabaseError(readError, "load account preferences");
  const updates = {
    preferences: { ...(data?.preferences || {}), activeQuizId: id },
    updated_at: new Date().toISOString(),
  };
  if (data) {
    const { error } = await client
      .from("account_preferences")
      .update(updates)
      .eq("owner_id", ownerId);
    throwIfSupabaseError(error, "save quiz selection");
  } else {
    const { error } = await client
      .from("account_preferences")
      .insert({ owner_id: ownerId, ...updates });
    throwIfSupabaseError(error, "save quiz selection");
  }
}
