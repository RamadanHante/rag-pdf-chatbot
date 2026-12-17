import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./createTestServer.js";
import {
  createInitialQuizState,
  getQuestionFeedback,
  getQuizProgress,
  getQuizRequestError,
  isAnswerCorrect,
  quizReducer,
} from "../src/quizLogic.js";

const quiz = {
  title: "Science review",
  source: { type: "general", topic: "Science" },
  questions: [
    {
      id: "single-1",
      type: "single_choice",
      prompt: "Which is a planet?",
      choices: [
        { id: "single-earth", text: "Earth" },
        { id: "single-moon", text: "The Moon" },
      ],
      correct_answer: "single-earth",
      explanation: "Earth orbits the Sun.",
      source_pages: [],
    },
    {
      id: "multi-1",
      type: "multiple_select",
      prompt: "Select the states of matter.",
      choices: [
        { id: "multi-solid", text: "Solid" },
        { id: "multi-liquid", text: "Liquid" },
        { id: "multi-plasma", text: "Plasma" },
      ],
      correct_answer: ["multi-solid", "multi-liquid"],
      explanation: "Solid and liquid are states of matter.",
      source_pages: [],
    },
    {
      id: "boolean-1",
      type: "true_false",
      prompt: "Water freezes at 0°C at standard pressure.",
      correct_answer: true,
      explanation: "At standard pressure, pure water freezes at 0°C.",
      source_pages: [2],
    },
  ],
};

const answer = (state, question, value) =>
  quizReducer(state, { type: "set-answer", questionId: question.id, answer: value });
const answerImmediately = (state, question, value) =>
  quizReducer(state, {
    type: "answer-immediate",
    questionId: question.id,
    question,
    answer: value,
  });
const submit = (state, question) =>
  quizReducer(state, { type: "submit", questionId: question.id, question });

assert.equal(isAnswerCorrect(quiz.questions[0], "single-earth"), true);
assert.equal(isAnswerCorrect(quiz.questions[0], "single-moon"), false);
assert.equal(isAnswerCorrect(quiz.questions[0], undefined), false);
assert.equal(isAnswerCorrect(quiz.questions[1], ["multi-liquid", "multi-solid"]), true);
assert.equal(isAnswerCorrect(quiz.questions[1], ["multi-solid"]), false);
assert.equal(isAnswerCorrect(quiz.questions[1], ["multi-solid", "multi-plasma"]), false);
assert.equal(isAnswerCorrect(quiz.questions[2], true), true);
assert.equal(isAnswerCorrect(quiz.questions[2], "true"), false);

let state = createInitialQuizState();
assert.equal(getQuestionFeedback(quiz.questions[0], state), null);
state = submit(state, quiz.questions[0]);
assert.equal(state.submitted["single-1"], undefined, "unanswered questions cannot be submitted");
state = answer(state, quiz.questions[0], "single-earth");
state = submit(state, quiz.questions[0]);
assert.deepEqual(getQuestionFeedback(quiz.questions[0], state), {
  correct: true,
  label: "Correct",
});
state = answer(state, quiz.questions[1], ["multi-solid"]);
state = submit(state, quiz.questions[1]);
assert.deepEqual(getQuestionFeedback(quiz.questions[1], state), {
  correct: false,
  label: "Wrong",
});
state = answer(state, quiz.questions[2], false);
state = submit(state, quiz.questions[2]);
assert.deepEqual(getQuizProgress(quiz, state), {
  total: 3,
  answered: 3,
  correct: 1,
  complete: true,
  percentage: 33,
});
state = quizReducer(state, { type: "reset" });
assert.deepEqual(getQuizProgress(quiz, state), {
  total: 3,
  answered: 0,
  correct: 0,
  complete: false,
  percentage: 0,
});
assert.equal(getQuestionFeedback(quiz.questions[0], state), null);

let immediateState = createInitialQuizState();
immediateState = answerImmediately(immediateState, quiz.questions[0], "single-moon");
assert.deepEqual(getQuestionFeedback(quiz.questions[0], immediateState), {
  correct: false,
  label: "Wrong",
});
const gradedImmediateState = immediateState;
immediateState = answerImmediately(immediateState, quiz.questions[0], "single-earth");
assert.deepEqual(immediateState, gradedImmediateState, "graded questions cannot be answered twice");
immediateState = answerImmediately(immediateState, quiz.questions[2], false);
assert.deepEqual(getQuestionFeedback(quiz.questions[2], immediateState), {
  correct: false,
  label: "Wrong",
});
immediateState = answer(immediateState, quiz.questions[1], ["multi-solid", "multi-liquid"]);
assert.equal(immediateState.submitted["multi-1"], undefined, "multiple-select answers wait for Check answer");
immediateState = submit(immediateState, quiz.questions[1]);
assert.equal(immediateState.submitted["multi-1"], true);

let delayedState = createInitialQuizState();
delayedState = answer(delayedState, quiz.questions[0], "single-earth");
delayedState = answer(delayedState, quiz.questions[1], ["multi-solid", "multi-liquid"]);
assert.equal(getQuestionFeedback(quiz.questions[0], delayedState), null);
assert.equal(getQuestionFeedback(quiz.questions[1], delayedState), null);
assert.deepEqual(
  quizReducer(delayedState, { type: "submit-all", questions: quiz.questions }),
  delayedState,
  "unanswered quiz submissions are rejected",
);
delayedState = answer(delayedState, quiz.questions[2], true);
assert.equal(getQuestionFeedback(quiz.questions[2], delayedState), null);
const submittedState = quizReducer(delayedState, {
  type: "submit-all",
  questions: quiz.questions,
});
assert.equal(getQuizProgress(quiz, submittedState).complete, true);
assert.deepEqual(getQuestionFeedback(quiz.questions[0], submittedState), {
  correct: true,
  label: "Correct",
});
assert.deepEqual(getQuestionFeedback(quiz.questions[1], submittedState), {
  correct: true,
  label: "Correct",
});
assert.deepEqual(getQuestionFeedback(quiz.questions[2], submittedState), {
  correct: true,
  label: "Correct",
});
assert.equal(
  quizReducer(submittedState, { type: "submit-all", questions: quiz.questions }),
  submittedState,
  "completed quizzes cannot be submitted twice",
);

assert.match(getQuizRequestError("general", "  ", null), /Enter a topic/);
assert.match(getQuizRequestError("selected_pdf", "", null), /Select a ready PDF/);
assert.match(
  getQuizRequestError("selected_pdf", "", { id: "doc-1", status: "processing" }),
  /not ready/,
);
assert.equal(getQuizRequestError("selected_pdf", "", { id: "doc-1", status: "ready" }), null);
assert.equal(getQuizRequestError("general", "Science", null), null);

const server = await createTestServer();
const originalFetch = globalThis.fetch;

try {
  const api = await server.ssrLoadModule("/src/api.js");
  const { default: QuizCard } = await server.ssrLoadModule("/src/components/QuizCard.jsx");
  const { default: QuizGenerator } = await server.ssrLoadModule("/src/components/QuizGenerator.jsx");
  const { default: QuizPage } = await server.ssrLoadModule("/src/pages/QuizPage.jsx");
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => quiz };
  };

  const generalRequest = {
    source: "general",
    topic: "Science",
    question_count: 3,
    difficulty: "easy",
    question_type: "single_choice",
  };
  await api.sendQuiz(generalRequest);
  assert.equal(requests[0].url, "/api/guest/session");
  assert.equal(requests[1].url, "/api/quiz");
  assert.deepEqual(JSON.parse(requests[1].options.body), generalRequest);
  assert.equal(requests[1].options.headers["X-Selected-Document-ID"], undefined);

  const pdfRequest = {
    source: "selected_pdf",
    question_count: 5,
    difficulty: "medium",
    question_type: "multiple_select",
  };
  await api.sendQuiz(pdfRequest, "document-7");
  assert.equal(requests[2].url, "/api/quiz");
  assert.deepEqual(JSON.parse(requests[2].options.body), pdfRequest);
  assert.equal(requests[2].options.headers["X-Selected-Document-ID"], "document-7");
  assert.throws(() => api.sendQuiz(pdfRequest), /Select a ready PDF/);
  assert.throws(() => api.sendQuiz(pdfRequest, "  "), /Select a ready PDF/);

  globalThis.fetch = async () => ({
    ok: false,
    status: 422,
    json: async () => ({ detail: "Please check your input and try again." }),
  });
  await assert.rejects(api.sendQuiz(generalRequest), /Please check your input/);

  const quizHtml = renderToStaticMarkup(React.createElement(QuizCard, { quiz }));
  for (const [name, text] of [
    ["single-choice question", "Which is a planet?"],
    ["multiple-select question", "Select the states of matter."],
    ["true/false question", "Choose true or false"],
    ["question page references", "Source pages: p. 2"],
  ]) {
    assert.ok(quizHtml.includes(text), `${name} did not render`);
  }
  assert.doesNotMatch(quizHtml, /Earth orbits the Sun|single-earth|multi-solid/, "answers and explanations stay hidden before checking");
  assert.match(quizHtml, /Check answer/);
  assert.match(quizHtml, /Checked 0 of 3/);
  const delayedQuizHtml = renderToStaticMarkup(
    React.createElement(QuizCard, { quiz, feedbackMode: "after_completion" }),
  );
  assert.match(delayedQuizHtml, /Submit quiz/);
  assert.doesNotMatch(delayedQuizHtml, /Check answer|Earth orbits the Sun|single-earth/);
  const restoredQuizHtml = renderToStaticMarkup(
    React.createElement(QuizCard, {
      quiz,
      initialState: {
        answers: { "single-1": "single-earth" },
        submitted: { "single-1": true },
      },
    }),
  );
  assert.match(restoredQuizHtml, /Correct\./, "saved feedback is restored with the quiz");
  assert.match(restoredQuizHtml, /Checked 1 of 3/);

  const generatorHtml = renderToStaticMarkup(
    React.createElement(QuizGenerator, { activeDoc: null }),
  );
  assert.match(generatorHtml, /General knowledge/);
  assert.match(generatorHtml, /Topic \(required\)/);
  assert.match(generatorHtml, /Question type/);
  assert.match(generatorHtml, /Single choice/);
  assert.match(generatorHtml, /True\/False/);
  assert.match(generatorHtml, /Multiple select/);
  assert.match(generatorHtml, /Answer feedback/);
  assert.match(generatorHtml, /After completing quiz/);
  assert.match(generatorHtml, /value="1"/);
  assert.match(generatorHtml, /value="10"/);
  assert.match(generatorHtml, /Enter a topic for a general-knowledge quiz/);

  const quizPageHtml = renderToStaticMarkup(
    React.createElement(QuizPage, { documents: [], activeDoc: null }),
  );
  assert.match(quizPageHtml, /Quiz library/);
  assert.match(quizPageHtml, /Saved quizzes/);
  assert.match(quizPageHtml, /Build a quiz/);

  console.log("Quiz API, request gating, quiz rendering, scoring, feedback, and retry checks passed.");
} finally {
  globalThis.fetch = originalFetch;
  await server.close();
}
