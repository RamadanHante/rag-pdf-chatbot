export function updateQuizAnswer(quiz, answers, questionId, choiceId) {
  const question = quiz?.questions?.find((item) => item.id === questionId);
  if (!question || !question.choices.some((choice) => choice.id === choiceId)) {
    return answers;
  }

  if (question.type === "multiple_select") {
    const selected = new Set(Array.isArray(answers[questionId]) ? answers[questionId] : []);
    if (selected.has(choiceId)) selected.delete(choiceId);
    else selected.add(choiceId);
    return { ...answers, [questionId]: [...selected] };
  }
  return { ...answers, [questionId]: choiceId };
}

export function isInteractiveQuizRequest(question) {
  if (typeof question !== "string" || !question.trim()) return false;
  const text = question.trim();
  if (/\b(?:quiz|test)\s+me\b/i.test(text)) return true;
  if (/\b(?:quiz|poll)\s+(?:app|application|generator|software|tool|website|program)\b/i.test(text)) {
    return false;
  }
  if (/\b(?:do\s+not|don't|never|avoid|stop)\b.{0,60}\b(?:generate|create|make|build)\b/i.test(text)) {
    return false;
  }
  if (/^(?:how|what|why|when|where)\b/i.test(text)) return false;
  if (/\bhow\s+(?:do|can|should|to)\b/i.test(text)) return false;

  const targetPattern =
    /\b(?:quiz(?:zes)?|poll(?:[- ]form)?|practice[- ]tests?|\d+\s*[- ]?\s*questions?|multiple[- ]choice|true[- ]false|mcqs?)\b/gi;
  const actionPattern =
    /\b(?:generate|create|make|build|prepare|give|get|write|start|want|need|would\s+like)\b/i;
  for (const match of text.matchAll(targetPattern)) {
    if (actionPattern.test(text.slice(Math.max(0, match.index - 120), match.index))) {
      return true;
    }
  }
  return false;
}

export function inspectQuizResponse(question, response, isValidQuizPayload) {
  if (response?.quiz != null) {
    return isValidQuizPayload(response.quiz)
      ? { kind: "quiz", quiz: response.quiz }
      : { kind: "malformed" };
  }
  return isInteractiveQuizRequest(question)
    ? { kind: "missing" }
    : { kind: "ordinary" };
}

export function isQuestionAnswered(question, answers) {
  const answer = answers?.[question.id];
  return question.type === "multiple_select"
    ? Array.isArray(answer) && answer.length > 0
    : typeof answer === "string" && answer.length > 0;
}

export function canSubmitQuiz(quiz, state) {
  return Boolean(
    quiz &&
      state &&
      !state.submitted &&
      quiz.questions?.length &&
      quiz.questions.every((question) => isQuestionAnswered(question, state.answers))
  );
}

export function submitQuizState(state) {
  if (!state || !canSubmitQuiz(state.quiz, state)) return state;
  return { ...state, submitted: true };
}

function selectedChoiceIds(question, answer) {
  if (question.type === "multiple_select") {
    return Array.isArray(answer) ? [...answer].sort() : [];
  }
  return typeof answer === "string" ? [answer] : [];
}

export function gradeQuiz(quiz, answers) {
  const correct = quiz.questions.reduce((score, question) => {
    const expected = [...question.correct_choice_ids].sort();
    const selected = selectedChoiceIds(question, answers?.[question.id]);
    const matches =
      expected.length === selected.length &&
      expected.every((choiceId, index) => choiceId === selected[index]);
    return score + (matches ? 1 : 0);
  }, 0);
  const total = quiz.questions.length;
  return {
    correct,
    incorrect: total - correct,
    total,
    percentage: total ? Math.round((correct / total) * 100) : 0,
  };
}
