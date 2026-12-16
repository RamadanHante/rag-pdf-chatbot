import { useEffect, useReducer, useRef, useState } from "react";
import {
  createInitialQuizState,
  getQuestionFeedback,
  getQuizProgress,
  isQuestionAnswered,
  quizReducer,
} from "../quizLogic.js";

function correctAnswerText(question) {
  const answers = Array.isArray(question.correct_answer)
    ? question.correct_answer
    : [question.correct_answer];
  if (question.type === "true_false") return answers[0] ? "True" : "False";
  return question.choices
    .filter((choice) => answers.includes(choice.id))
    .map((choice) => choice.text)
    .join(", ");
}

function QuestionChoices({ question, answer, submitted, feedbackMode, dispatch }) {
  const immediate = feedbackMode === "immediate";
  if (question.type === "true_false") {
    return (
      <fieldset className="quiz-choices">
        <legend className="sr-only">Choose true or false</legend>
        {[true, false].map((value) => (
          <label className="quiz-choice" key={String(value)}>
            <input
              type="radio"
              name={`answer-${question.id}`}
              checked={answer === value}
              disabled={submitted}
              onChange={() => dispatch({
                type: immediate ? "answer-immediate" : "set-answer",
                questionId: question.id,
                question,
                answer: value,
              })}
            />
            <span>{value ? "True" : "False"}</span>
          </label>
        ))}
      </fieldset>
    );
  }

  const multiple = question.type === "multiple_select";
  const selected = Array.isArray(answer) ? answer : [];
  return (
    <fieldset className="quiz-choices">
      <legend className="sr-only">{multiple ? "Select all correct answers" : "Choose one answer"}</legend>
      {question.choices.map((choice) => (
        <label className="quiz-choice" key={choice.id}>
          <input
            type={multiple ? "checkbox" : "radio"}
            name={`answer-${question.id}`}
            checked={multiple ? selected.includes(choice.id) : answer === choice.id}
            disabled={submitted}
            onChange={() => {
              if (multiple) {
                dispatch({ type: "toggle-choice", questionId: question.id, choiceId: choice.id });
              } else {
                dispatch({
                  type: immediate ? "answer-immediate" : "set-answer",
                  questionId: question.id,
                  question,
                  answer: choice.id,
                });
              }
            }}
          />
          <span>{choice.text}</span>
        </label>
      ))}
    </fieldset>
  );
}

function QuizQuestionCard({ question, index, state, feedbackMode, dispatch }) {
  const answer = state.answers[question.id];
  const submitted = Boolean(state.submitted[question.id]);
  const feedback = getQuestionFeedback(question, state);
  const answered = isQuestionAnswered(question, answer);
  const typeHint = question.type === "multiple_select" ? "Select all that apply" : null;

  return (
    <section className="quiz-question" aria-labelledby={`quiz-question-${question.id}`}>
      <div className="quiz-question-number">Question {index + 1}</div>
      <h3 id={`quiz-question-${question.id}`}>{question.prompt}</h3>
      {typeHint && <p className="quiz-question-hint">{typeHint}</p>}
      <QuestionChoices
        question={question}
        answer={answer}
        submitted={submitted}
        feedbackMode={feedbackMode}
        dispatch={dispatch}
      />
      {feedbackMode === "immediate" && question.type === "multiple_select" && !submitted && (
        <button
          className="btn small-btn"
          type="button"
          disabled={!answered}
          onClick={() => dispatch({ type: "submit", questionId: question.id, question })}
        >
          Check answer
        </button>
      )}
      {feedback && (
        <div className={`quiz-feedback ${feedback.correct ? "correct" : "incorrect"}`} role="status">
          <strong>{feedback.label}.</strong>
          {!feedback.correct && (
            <p><strong>Correct answer:</strong> {correctAnswerText(question)}</p>
          )}
          <p>{question.explanation}</p>
        </div>
      )}
      {question.source_pages?.length > 0 && (
        <p className="quiz-source-pages">Source pages: {question.source_pages.map((page) => `p. ${page}`).join(", ")}</p>
      )}
    </section>
  );
}

export default function QuizCard({
  quiz,
  feedbackMode = "immediate",
  initialState = null,
  onStateChange,
}) {
  const [state, dispatch] = useReducer(
    quizReducer,
    initialState || createInitialQuizState(),
  );
  const lastNotifiedState = useRef(state);
  const [confirming, setConfirming] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const progress = getQuizProgress(quiz, state);
  const answeredCount = quiz.questions.filter((question) =>
    isQuestionAnswered(question, state.answers[question.id]),
  ).length;
  const displayedProgress = feedbackMode === "immediate"
    ? progress.answered
    : answeredCount;
  const sourceLabel = quiz.source.type === "general"
    ? `General knowledge · ${quiz.source.topic}`
    : `Selected PDF · ${quiz.source.document_name}`;

  useEffect(() => {
    if (lastNotifiedState.current === state) return;
    lastNotifiedState.current = state;
    onStateChange?.(state);
  }, [onStateChange, state]);

  const requestSubmission = () => {
    const unanswered = quiz.questions
      .map((question, index) => ({ question, number: index + 1 }))
      .filter(({ question }) => !isQuestionAnswered(question, state.answers[question.id]))
      .map(({ number }) => number);
    if (unanswered.length) {
      setSubmitError(`Answer all questions before submitting. Unanswered: ${unanswered.join(", ")}.`);
      setConfirming(false);
      return;
    }
    setSubmitError("");
    setConfirming(true);
  };

  const confirmSubmission = () => {
    dispatch({ type: "submit-all", questions: quiz.questions });
    setConfirming(false);
  };

  const resetQuiz = () => {
    dispatch({ type: "reset" });
    setConfirming(false);
    setSubmitError("");
  };

  return (
    <article className="quiz-card" aria-labelledby="quiz-title">
      <header className="quiz-card-header">
        <div>
          <span className="eyebrow">Interactive quiz</span>
          <h2 id="quiz-title">{quiz.title}</h2>
          <p className="quiz-card-source">{sourceLabel}</p>
        </div>
        <div
          className="quiz-progress"
          aria-label={`${feedbackMode === "immediate" ? "Checked" : "Answered"} ${displayedProgress} of ${progress.total} questions`}
        >
          <span>
            {feedbackMode === "immediate" ? "Checked" : "Answered"} {displayedProgress} of {progress.total}
          </span>
          <progress value={displayedProgress} max={progress.total} />
        </div>
      </header>
      {quiz.questions.map((question, index) => (
        <QuizQuestionCard
          key={question.id}
          question={question}
          index={index}
          state={state}
          feedbackMode={feedbackMode}
          dispatch={dispatch}
        />
      ))}
      {feedbackMode === "after_completion" && !progress.complete && (
        <div className="quiz-submit">
          {submitError && <p className="quiz-submit-error" role="alert">{submitError}</p>}
          {confirming ? (
            <div className="quiz-confirmation" role="group" aria-label="Confirm quiz submission">
              <p>Submit your answers now? You will not be able to change them.</p>
              <button className="btn primary" type="button" onClick={confirmSubmission}>
                Confirm submission
              </button>
              <button className="btn" type="button" onClick={() => setConfirming(false)}>
                Keep answering
              </button>
            </div>
          ) : (
            <button className="btn primary" type="button" onClick={requestSubmission}>
              Submit quiz
            </button>
          )}
        </div>
      )}
      {progress.complete && (
        <div className="quiz-score" role="status">
          <strong>Final score: {progress.correct} / {progress.total} ({progress.percentage}%)</strong>
          <button className="btn" type="button" onClick={resetQuiz}>
            Retry quiz
          </button>
        </div>
      )}
    </article>
  );
}
