const choiceIdsFor = (question) =>
  Array.isArray(question.choices) ? question.choices.map((choice) => choice.id) : [];

export function isQuestionAnswered(question, answer) {
  if (question.type === "single_choice") {
    return typeof answer === "string" && choiceIdsFor(question).includes(answer);
  }
  if (question.type === "multiple_select") {
    const validIds = choiceIdsFor(question);
    return (
      Array.isArray(answer) &&
      answer.length > 0 &&
      answer.every((id) => validIds.includes(id)) &&
      new Set(answer).size === answer.length
    );
  }
  return question.type === "true_false" && typeof answer === "boolean";
}

export function isAnswerCorrect(question, answer) {
  if (!isQuestionAnswered(question, answer)) return false;
  if (question.type === "multiple_select") {
    const selected = new Set(answer);
    const correct = new Set(question.correct_answer);
    return (
      selected.size === correct.size &&
      [...selected].every((choiceId) => correct.has(choiceId))
    );
  }
  return answer === question.correct_answer;
}

export function createInitialQuizState() {
  return { answers: {}, submitted: {} };
}

export function quizReducer(state, action) {
  if (action.type === "reset") return createInitialQuizState();
  if (action.type === "submit-all") {
    if (
      !Array.isArray(action.questions) ||
      !action.questions.every((question) =>
        isQuestionAnswered(question, state.answers[question.id]),
      ) ||
      action.questions.every((question) => state.submitted[question.id])
    ) {
      return state;
    }

    return {
      ...state,
      submitted: {
        ...state.submitted,
        ...Object.fromEntries(action.questions.map((question) => [question.id, true])),
      },
    };
  }

  const questionId = action.questionId;
  if (state.submitted[questionId]) return state;

  if (action.type === "answer-immediate") {
    if (
      !action.question ||
      !["single_choice", "true_false"].includes(action.question.type) ||
      !isQuestionAnswered(action.question, action.answer)
    ) {
      return state;
    }
    return {
      ...state,
      answers: { ...state.answers, [questionId]: action.answer },
      submitted: { ...state.submitted, [questionId]: true },
    };
  }

  if (action.type === "set-answer") {
    return {
      ...state,
      answers: { ...state.answers, [questionId]: action.answer },
    };
  }

  if (action.type === "toggle-choice") {
    const current = state.answers[questionId] || [];
    const selected = current.includes(action.choiceId)
      ? current.filter((id) => id !== action.choiceId)
      : [...current, action.choiceId];
    return {
      ...state,
      answers: { ...state.answers, [questionId]: selected },
    };
  }

  if (action.type === "submit") {
    if (!isQuestionAnswered(action.question, state.answers[questionId])) {
      return state;
    }
    return {
      ...state,
      submitted: { ...state.submitted, [questionId]: true },
    };
  }

  return state;
}

export function getQuestionFeedback(question, state) {
  if (!state.submitted[question.id]) return null;
  const correct = isAnswerCorrect(question, state.answers[question.id]);
  return {
    correct,
    label: correct ? "Correct" : "Wrong",
  };
}

export function getQuizProgress(quiz, state) {
  const total = quiz.questions.length;
  const answered = quiz.questions.filter((question) => state.submitted[question.id]).length;
  const correct = quiz.questions.filter(
    (question) =>
      state.submitted[question.id] &&
      isAnswerCorrect(question, state.answers[question.id]),
  ).length;

  return {
    total,
    answered,
    correct,
    complete: total > 0 && answered === total,
    percentage: total ? Math.round((correct / total) * 100) : 0,
  };
}

export function getQuizRequestError(source, topic, activeDocument) {
  if (source === "general" && !topic.trim()) {
    return "Enter a topic for a general-knowledge quiz.";
  }
  if (
    source === "selected_pdf" &&
    (activeDocument?.status !== "ready" ||
      typeof activeDocument.id !== "string" ||
      !activeDocument.id.trim())
  ) {
    return activeDocument
      ? "The selected PDF is not ready yet. Choose a ready PDF to continue."
      : "Select a ready PDF to generate a document quiz.";
  }
  return null;
}
