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
  label: "Not quite",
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
  };
  await api.sendQuiz(generalRequest);
  assert.equal(requests[0].url, "/api/quiz");
  assert.deepEqual(JSON.parse(requests[0].options.body), generalRequest);
  assert.equal(requests[0].options.headers["X-Selected-Document-ID"], undefined);

  const pdfRequest = {
    source: "selected_pdf",
    question_count: 5,
    difficulty: "medium",
  };
  await api.sendQuiz(pdfRequest, "document-7");
  assert.equal(requests[1].url, "/api/quiz");
  assert.deepEqual(JSON.parse(requests[1].options.body), pdfRequest);
  assert.equal(requests[1].options.headers["X-Selected-Document-ID"], "document-7");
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
  assert.match(quizHtml, /0 \/ 3 checked/);

  const generatorHtml = renderToStaticMarkup(
    React.createElement(QuizGenerator, { activeDoc: null }),
  );
  assert.match(generatorHtml, /General knowledge/);
  assert.match(generatorHtml, /Topic \(required\)/);
  assert.match(generatorHtml, /Enter a topic for a general-knowledge quiz/);

  console.log("Quiz API, request gating, quiz rendering, scoring, feedback, and retry checks passed.");
} finally {
  globalThis.fetch = originalFetch;
  await server.close();
}
