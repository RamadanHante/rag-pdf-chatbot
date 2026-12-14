import { useReducer } from "react";
import {
  createInitialQuizState,
  getQuestionFeedback,
  getQuizProgress,
  isQuestionAnswered,
  quizReducer,
} from "../quizLogic.js";

function QuestionChoices({ question, answer, submitted, dispatch }) {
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
              onChange={() => dispatch({ type: "set-answer", questionId: question.id, answer: value })}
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
            onChange={() => dispatch(
              multiple
                ? { type: "toggle-choice", questionId: question.id, choiceId: choice.id }
                : { type: "set-answer", questionId: question.id, answer: choice.id },
            )}
          />
          <span>{choice.text}</span>
        </label>
      ))}
    </fieldset>
  );
}

function QuizQuestionCard({ question, index, state, dispatch }) {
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
      <QuestionChoices question={question} answer={answer} submitted={submitted} dispatch={dispatch} />
      {!submitted && (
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
          <p>{question.explanation}</p>
        </div>
      )}
      {question.source_pages?.length > 0 && (
        <p className="quiz-source-pages">Source pages: {question.source_pages.map((page) => `p. ${page}`).join(", ")}</p>
      )}
    </section>
  );
}

export default function QuizCard({ quiz }) {
  const [state, dispatch] = useReducer(quizReducer, undefined, createInitialQuizState);
  const progress = getQuizProgress(quiz, state);
  const sourceLabel = quiz.source.type === "general"
    ? `General knowledge · ${quiz.source.topic}`
    : `Selected PDF · ${quiz.source.document_name}`;

  return (
    <article className="quiz-card" aria-labelledby="quiz-title">
      <header className="quiz-card-header">
        <div>
          <span className="eyebrow">Interactive quiz</span>
          <h2 id="quiz-title">{quiz.title}</h2>
          <p className="quiz-card-source">{sourceLabel}</p>
        </div>
        <div className="quiz-progress" aria-label={`Checked ${progress.answered} of ${progress.total} questions`}>
          <span>{progress.answered} / {progress.total} checked</span>
          <progress value={progress.answered} max={progress.total} />
        </div>
      </header>
      {quiz.questions.map((question, index) => (
        <QuizQuestionCard
          key={question.id}
          question={question}
          index={index}
          state={state}
          dispatch={dispatch}
        />
      ))}
      {progress.complete && (
        <div className="quiz-score" role="status">
          <strong>Final score: {progress.correct} / {progress.total} ({progress.percentage}%)</strong>
          <button className="btn" type="button" onClick={() => dispatch({ type: "reset" })}>
            Retry quiz
          </button>
        </div>
      )}
    </article>
  );
}
