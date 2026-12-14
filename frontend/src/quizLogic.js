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
