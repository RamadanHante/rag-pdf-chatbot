import assert from "node:assert/strict";
import {
  createInitialQuizState,
  quizReducer,
} from "../src/quizLogic.js";
import {
  createQuizRecord,
  createQuizStorage,
  updateQuizRecord,
} from "../src/services/quizStorage.js";

class FakeRequest {
  onsuccess = null;
  onerror = null;
  onupgradeneeded = null;
  onblocked = null;
  result = undefined;
  error = null;
}

class FakeTransaction {
  constructor(database, storeNames, mode) {
    this.database = database;
    this.storeNames = Array.isArray(storeNames) ? storeNames : [storeNames];
    this.mode = mode;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.error = null;
  }

  objectStore(name) {
    assert.ok(this.storeNames.includes(name));
    const records = this.database.stores.get(name);
    const keyPath = this.database.keyPaths.get(name);
    const request = (operation) => {
      const result = new FakeRequest();
      setTimeout(() => {
        try {
          result.result = structuredClone(operation());
          result.onsuccess?.();
        } catch (error) {
          result.error = error;
          this.error = error;
          result.onerror?.();
          this.onabort?.();
          return;
        }
        queueMicrotask(() => this.oncomplete?.());
      }, 0);
      return result;
    };

    return {
      getAll: () => request(() => [...records.values()]),
      get: (key) => request(() => records.get(key)),
      put: (record) => request(() => {
        if (this.mode !== "readwrite") throw new Error("Read-only transaction");
        records.set(record[keyPath], record);
        return record[keyPath];
      }),
      delete: (key) => request(() => {
        if (this.mode !== "readwrite") throw new Error("Read-only transaction");
        records.delete(key);
      }),
    };
  }

  abort() {
    this.onabort?.();
  }
}

class FakeDatabase {
  constructor() {
    this.stores = new Map();
    this.keyPaths = new Map();
    this.objectStoreNames = {
      contains: (name) => this.stores.has(name),
    };
    this.onversionchange = null;
  }

  createObjectStore(name, options) {
    this.stores.set(name, new Map());
    this.keyPaths.set(name, options.keyPath);
  }

  transaction(storeNames, mode) {
    return new FakeTransaction(this, storeNames, mode);
  }

  close() {}
}

class FakeIndexedDB {
  constructor() {
    this.databases = new Map();
  }

  open(name, version) {
    const request = new FakeRequest();
    setTimeout(() => {
      let database = this.databases.get(name);
      if (!database) {
        database = new FakeDatabase();
        database.version = 0;
        this.databases.set(name, database);
      }
      if (database.version < version) {
        const oldVersion = database.version;
        database.version = version;
        request.result = database;
        request.onupgradeneeded?.({ oldVersion });
      }
      request.result = database;
      request.onsuccess?.();
    }, 0);
    return request;
  }
}

function makeQuiz(topic) {
  return {
    title: `${topic} quiz`,
    source: { type: "general", topic },
    questions: [{
      id: "q1",
      type: "single_choice",
      prompt: `Question about ${topic}?`,
      choices: [
        { id: "correct", text: "Correct answer" },
        { id: "incorrect", text: "Incorrect answer" },
      ],
      correct_answer: "correct",
      explanation: "The correct answer is supported by the source.",
      source_pages: [],
    }],
  };
}

const indexedDB = new FakeIndexedDB();
const firstStorage = createQuizStorage(() => indexedDB);
const immediateQuiz = makeQuiz("Astronomy");
const immediateRecord = createQuizRecord({
  quiz: immediateQuiz,
  questionType: "single_choice",
  questionCount: 1,
  difficulty: "easy",
  feedbackMode: "immediate",
});
const delayedQuiz = makeQuiz("Botany");
const delayedRecord = createQuizRecord({
  quiz: delayedQuiz,
  questionType: "single_choice",
  questionCount: 1,
  difficulty: "medium",
  feedbackMode: "after_completion",
});

const immediateState = quizReducer(createInitialQuizState(), {
  type: "answer-immediate",
  questionId: "q1",
  question: immediateQuiz.questions[0],
  answer: "correct",
});
const completedImmediate = updateQuizRecord(immediateRecord, immediateState);
const delayedAnswers = quizReducer(createInitialQuizState(), {
  type: "set-answer",
  questionId: "q1",
  answer: "incorrect",
});
const inProgressDelayed = updateQuizRecord(delayedRecord, delayedAnswers);

await firstStorage.saveQuiz(completedImmediate);
await firstStorage.saveQuiz(inProgressDelayed);
await firstStorage.saveActiveQuizId(delayedRecord.id);

const afterRefresh = createQuizStorage(() => indexedDB);
const restoredRecords = await afterRefresh.loadQuizzes();
assert.equal(restoredRecords.length, 2, "multiple quizzes survive a page reload");
assert.equal(await afterRefresh.loadActiveQuizId(), delayedRecord.id);
assert.equal(
  restoredRecords.find((record) => record.id === immediateRecord.id).score.percentage,
  100,
  "immediate grading and final score are persisted",
);
assert.deepEqual(
  restoredRecords.find((record) => record.id === delayedRecord.id).state,
  { answers: { q1: "incorrect" }, submitted: {} },
  "an unsubmitted answer is restored",
);

const submittedDelayed = quizReducer(delayedAnswers, {
  type: "submit-all",
  questions: delayedQuiz.questions,
});
await afterRefresh.saveQuiz(updateQuizRecord(inProgressDelayed, submittedDelayed));

const afterSubmission = createQuizStorage(() => indexedDB);
const submittedRecord = (await afterSubmission.loadQuizzes()).find(
  (record) => record.id === delayedRecord.id,
);
assert.deepEqual(submittedRecord.state.submitted, { q1: true });
assert.deepEqual(submittedRecord.score, { correct: 0, total: 1, percentage: 0 });
assert.equal(submittedRecord.completionStatus, "completed");
assert.ok(submittedRecord.completedAt);

await afterSubmission.deleteQuiz(immediateRecord.id);
assert.deepEqual(
  (await createQuizStorage(() => indexedDB).loadQuizzes()).map((record) => record.id),
  [delayedRecord.id],
  "deleting one quiz retains the others",
);

await assert.rejects(
  createQuizStorage(() => undefined).loadQuizzes(),
  /IndexedDB is not available/,
);
const failingIndexedDB = {
  open() {
    const request = new FakeRequest();
    setTimeout(() => {
      request.error = new Error("Storage denied");
      request.onerror?.();
    }, 0);
    return request;
  },
};
await assert.rejects(
  createQuizStorage(() => failingIndexedDB).loadQuizzes(),
  /Could not open the quiz library/,
);

console.log("Quiz IndexedDB persistence, resume, scoring, deletion, and failure checks passed.");
