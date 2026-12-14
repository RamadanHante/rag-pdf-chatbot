import { isQuestionAnswered } from "./quizLogic.js";

const STORAGE_KEY = "agentQuizStates";
const DIFFICULTIES = new Set(["easy", "medium", "hard"]);
const QUESTION_TYPES = new Set(["single_select", "multiple_select", "true_false"]);

function sanitizeQuiz(quiz) {
  if (
    !quiz ||
    typeof quiz !== "object" ||
    typeof quiz.quiz_id !== "string" ||
    quiz.quiz_id.length === 0 ||
    quiz.quiz_id.length > 100 ||
    typeof quiz.title !== "string" ||
    quiz.title.length === 0 ||
    typeof quiz.subject !== "string" ||
    quiz.subject.length === 0 ||
    !DIFFICULTIES.has(quiz.difficulty) ||
    !["pdf", "general"].includes(quiz.source_type) ||
    !Array.isArray(quiz.questions) ||
    quiz.questions.length < 1 ||
    quiz.questions.length > 10 ||
    quiz.question_count !== quiz.questions.length
  ) {
    return null;
  }

  const questions = [];
  for (const question of quiz.questions) {
    if (
      !question ||
      typeof question !== "object" ||
      typeof question.id !== "string" ||
      !QUESTION_TYPES.has(question.type) ||
      typeof question.prompt !== "string" ||
      question.prompt.length === 0 ||
      !Array.isArray(question.choices) ||
      question.choices.length < 2 ||
      !Array.isArray(question.correct_choice_ids) ||
      question.correct_choice_ids.length === 0 ||
      typeof question.explanation !== "string" ||
      !question.choice_explanations ||
      typeof question.choice_explanations !== "object" ||
      Array.isArray(question.choice_explanations)
    ) {
      return null;
    }
    const choiceIds = question.choices.map((choice) => choice?.id);
    if (
      question.choices.some(
        (choice) =>
          !choice ||
          typeof choice.id !== "string" ||
          typeof choice.text !== "string" ||
          choice.text.length === 0
      ) ||
      choiceIds.some((id) => typeof id !== "string") ||
      new Set(choiceIds).size !== choiceIds.length ||
      new Set(question.correct_choice_ids).size !== question.correct_choice_ids.length ||
      question.correct_choice_ids.some((id) => !choiceIds.includes(id))
    ) {
      return null;
    }
    if (
      Object.keys(question.choice_explanations).length !== choiceIds.length ||
      choiceIds.some(
        (id) =>
          typeof question.choice_explanations[id] !== "string" ||
          question.choice_explanations[id].length === 0
      ) ||
      (question.type !== "multiple_select" && question.correct_choice_ids.length !== 1) ||
      (question.type === "multiple_select" &&
        question.correct_choice_ids.length >= choiceIds.length) ||
      (question.type === "true_false" &&
        (question.choices.length !== 2 ||
          question.choices[0].text.toLowerCase() !== "true" ||
          question.choices[1].text.toLowerCase() !== "false"))
    ) {
      return null;
    }
    const sources = question.sources ?? [];
    if (
      !Array.isArray(sources) ||
      sources.some(
        (source) =>
          !source ||
          typeof source.document_id !== "string" ||
          typeof source.document_name !== "string" ||
          !Number.isInteger(source.page) ||
          source.page < 1 ||
          typeof source.snippet !== "string"
      )
    ) {
      return null;
    }
    questions.push(question);
  }
  return { ...quiz, questions };
}

export function isValidQuizPayload(quiz) {
  return sanitizeQuiz(quiz) !== null;
}

function sanitizeAnswers(quiz, answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return {};
  const clean = {};
  for (const question of quiz.questions) {
    const answer = answers[question.id];
    const choiceIds = new Set(question.choices.map((choice) => choice.id));
    if (question.type === "multiple_select") {
      if (Array.isArray(answer)) {
        const selected = [...new Set(answer.filter((id) => choiceIds.has(id)))];
        if (selected.length) clean[question.id] = selected;
      }
    } else if (typeof answer === "string" && choiceIds.has(answer)) {
      clean[question.id] = answer;
    }
  }
  return clean;
}

function sanitizeQuizState(state, id) {
  if (!state || typeof state !== "object") return null;
  const quiz = sanitizeQuiz(state.quiz);
  if (!quiz || quiz.quiz_id !== id) return null;
  const answers = sanitizeAnswers(quiz, state.answers);
  return {
    quiz,
    answers,
    submitted:
      state.submitted === true &&
      quiz.questions.every((question) => isQuestionAnswered(question, answers)),
  };
}

export function readQuizStates() {
  try {
    const stored = globalThis.localStorage.getItem(STORAGE_KEY);
    if (stored === null) return {};
    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed)
        .map(([id, state]) => [id, sanitizeQuizState(state, id)])
        .filter(([, state]) => state !== null)
    );
  } catch {
    return {};
  }
}

export function writeQuizStates(states) {
  try {
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(states));
  } catch {
    /* ignore unavailable storage */
  }
}
