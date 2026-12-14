import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import {
  canSubmitQuiz,
  gradeQuiz,
  inspectQuizResponse,
  isInteractiveQuizRequest,
  submitQuizState,
  updateQuizAnswer,
} from "../src/quizLogic.js";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
});
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  },
});

const quiz = {
  quiz_id: "quiz-1",
  title: "Core Concepts",
  subject: "Computer science",
  difficulty: "medium",
  question_count: 3,
  source_type: "general",
  questions: [
    {
      id: "q1",
      type: "single_select",
      prompt: "Choose one answer.",
      choices: [
        { id: "A", text: "First option" },
        { id: "B", text: "Second option" },
      ],
      correct_choice_ids: ["A"],
      explanation: "The first option is correct.",
      choice_explanations: {
        A: "First option explanation.",
        B: "Second option explanation.",
      },
      sources: [],
    },
    {
      id: "q2",
      type: "multiple_select",
      prompt: "Choose all correct answers.",
      choices: [
        { id: "A", text: "Third option" },
        { id: "B", text: "Fourth option" },
        { id: "C", text: "Fifth option" },
      ],
      correct_choice_ids: ["A", "C"],
      explanation: "The first and third options are correct.",
      choice_explanations: {
        A: "Third option explanation.",
        B: "Fourth option explanation.",
        C: "Fifth option explanation.",
      },
      sources: [],
    },
    {
      id: "q3",
      type: "true_false",
      prompt: "This statement is false.",
      choices: [
        { id: "A", text: "True" },
        { id: "B", text: "False" },
      ],
      correct_choice_ids: ["B"],
      explanation: "The statement itself is false.",
      choice_explanations: {
        A: "True would contradict the statement.",
        B: "False matches the statement.",
      },
      sources: [],
    },
  ],
};

try {
  const {
    default: QuizCard,
    QuizCardErrorBoundary,
  } = await server.ssrLoadModule("/src/components/QuizCard.jsx");
  const { default: ChatPage } = await server.ssrLoadModule("/src/pages/ChatPage.jsx");
  const quizStorage = await server.ssrLoadModule("/src/quizStorage.js");
  const conversationStorage = await server.ssrLoadModule("/src/agentConversationStorage.js");

  assert.equal(quizStorage.isValidQuizPayload(quiz), true);
  assert.equal(quizStorage.isValidQuizPayload({ quiz_id: "malformed" }), false);
  const errorBoundary = new QuizCardErrorBoundary({ children: null });
  errorBoundary.state = { hasError: true };
  assert.match(
    renderToStaticMarkup(errorBoundary.render()),
    /Quiz could not be displayed/,
  );

  for (const request of [
    "Generate a 5-question general knowledge quiz about Python.",
    "Create a 5-question quiz.",
    "Make an interactive quiz.",
    "Generate a quiz using my selected PDF.",
    "Create a poll-form quiz.",
  ]) {
    assert.equal(isInteractiveQuizRequest(request), true);
  }
  assert.equal(isInteractiveQuizRequest("What is a quiz?"), false);
  assert.equal(isInteractiveQuizRequest("How do I build a quiz app?"), false);
  assert.equal(isInteractiveQuizRequest("Can you create a quiz app?"), false);
  assert.equal(isInteractiveQuizRequest("Do not generate a quiz for this question."), false);
  assert.equal(
    inspectQuizResponse("Generate a quiz about Python", { answer: "text only" }, () => true).kind,
    "missing",
  );
  assert.equal(
    inspectQuizResponse(
      "Generate a quiz about Python",
      { answer: "text", quiz: { malformed: true } },
      () => false,
    ).kind,
    "malformed",
  );
  assert.equal(
    inspectQuizResponse("What is Python?", { answer: "Python is a language." }, () => false).kind,
    "ordinary",
  );

  let state = { quiz, answers: {}, submitted: false };
  assert.equal(canSubmitQuiz(quiz, state), false);
  state = {
    ...state,
    answers: updateQuizAnswer(quiz, state.answers, "q1", "A"),
  };
  state = {
    ...state,
    answers: updateQuizAnswer(quiz, state.answers, "q1", "B"),
  };
  assert.equal(state.answers.q1, "B", "single-select replaces its prior choice");

  state = {
    ...state,
    answers: updateQuizAnswer(quiz, state.answers, "q2", "A"),
  };
  state = {
    ...state,
    answers: updateQuizAnswer(quiz, state.answers, "q2", "C"),
  };
  assert.deepEqual(state.answers.q2, ["A", "C"], "multiple-select can hold two choices");
  state = {
    ...state,
    answers: updateQuizAnswer(quiz, state.answers, "q3", "B"),
  };
  assert.equal(state.answers.q3, "B", "true/false uses exactly one radio choice");
  assert.equal(canSubmitQuiz(quiz, state), true);

  const submitted = submitQuizState(state);
  assert.equal(submitted.submitted, true);
  assert.equal(submitQuizState(submitted), submitted, "submitting twice is idempotent");
  assert.deepEqual(gradeQuiz(quiz, submitted.answers), {
    correct: 2,
    incorrect: 1,
    total: 3,
    percentage: 67,
  });

  const beforeSubmission = renderToStaticMarkup(
    React.createElement(QuizCard, {
      quizId: quiz.quiz_id,
      quizState: { quiz, answers: {}, submitted: false },
    }),
  );
  assert.match(beforeSubmission, /Core Concepts/);
  assert.match(beforeSubmission, /3 questions/);
  assert.match(beforeSubmission, /0 of 3 answered/);
  assert.match(beforeSubmission, /type="radio"/);
  assert.match(beforeSubmission, /type="checkbox"/);
  assert.match(beforeSubmission, /Submit Quiz/);
  assert.doesNotMatch(beforeSubmission, /Correct answer|choice-explanation|The first option is correct/);
  assert.doesNotMatch(beforeSubmission, /checked=""/);

  const afterSubmission = renderToStaticMarkup(
    React.createElement(QuizCard, { quizId: quiz.quiz_id, quizState: submitted }),
  );
  assert.match(afterSubmission, /2 correct/);
  assert.match(afterSubmission, /1 incorrect/);
  assert.match(afterSubmission, /67%/);
  assert.match(afterSubmission, /quiz-answer-label">Correct/);
  assert.match(afterSubmission, /choice-explanation/);
  assert.match(afterSubmission, /Fourth option explanation/);
  assert.doesNotMatch(afterSubmission, /Submit Quiz/);

  const commonProps = {
    documents: [],
    activeDoc: null,
    uploads: [],
    uploadFile() {},
    dismissUpload() {},
    selectDocument() {},
    sending: false,
    historyLoading: false,
    clearing: false,
    onModeChange() {},
    onAsk() {},
    onClear() {},
    onGoDocuments() {},
  };
  const agentConversation = renderToStaticMarkup(
    React.createElement(ChatPage, {
      ...commonProps,
      mode: "agent",
      messages: [
        { role: "assistant", text: "I made a quiz." },
        { role: "quiz", quizId: quiz.quiz_id },
      ],
      quizStates: { [quiz.quiz_id]: { quiz, answers: {}, submitted: false } },
    }),
  );
  assert.match(agentConversation, /I made a quiz\./);
  assert.match(agentConversation, /aria-label="Interactive quiz: Core Concepts"/);

  const normalConversation = renderToStaticMarkup(
    React.createElement(ChatPage, {
      ...commonProps,
      mode: "normal",
      messages: [{ role: "assistant", text: "Normal chat remains unchanged." }],
    }),
  );
  assert.match(normalConversation, /Normal chat remains unchanged\./);
  assert.doesNotMatch(normalConversation, /Interactive quiz: Core Concepts/);

  conversationStorage.writeAgentConversations({
    __general__: [
      { role: "assistant", text: "I made a quiz." },
      { role: "quiz", quizId: quiz.quiz_id },
    ],
  });
  quizStorage.writeQuizStates({
    [quiz.quiz_id]: submitted,
  });
  const restoredMessages = conversationStorage.readAgentConversations();
  const restoredStates = quizStorage.readQuizStates();
  assert.deepEqual(restoredMessages.__general__[1], { role: "quiz", quizId: quiz.quiz_id });
  assert.equal(restoredStates[quiz.quiz_id].submitted, true);
  assert.deepEqual(restoredStates[quiz.quiz_id].answers, submitted.answers);

  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.quiz-card[\s\S]*?var\(--surface\)/);
  assert.match(css, /\.quiz-choice\.is-correct-choice/);
  assert.match(css, /@media \(max-width: 760px\)[\s\S]*?\.quiz-card/);
  assert.match(css, /:root\[data-theme="light"\][\s\S]*?--surface/);

  console.log("Interactive quiz rendering, selection, scoring, persistence, and theme checks passed.");
} finally {
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  } else {
    delete globalThis.localStorage;
  }
  await server.close();
}
