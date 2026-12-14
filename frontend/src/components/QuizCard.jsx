import { Component, useEffect, useRef } from "react";
import { canSubmitQuiz, gradeQuiz } from "../quizLogic.js";

export class QuizCardErrorBoundary extends Component {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error) {
    console.error("Interactive quiz rendering failed:", error?.name || "Error");
  }

  render() {
    if (this.state.hasError) {
      return (
        <section className="quiz-card quiz-unavailable" role="alert">
          <strong>Quiz could not be displayed</strong>
          <p>No answers were revealed. Retry the request to create a new quiz.</p>
        </section>
      );
    }
    return this.props.children;
  }
}

function choiceIsSelected(question, answers, choiceId) {
  const answer = answers?.[question.id];
  return question.type === "multiple_select"
    ? Array.isArray(answer) && answer.includes(choiceId)
    : answer === choiceId;
}

function questionIsCorrect(question, answers) {
  const answer = answers?.[question.id];
  const selected = question.type === "multiple_select"
    ? Array.isArray(answer) ? [...answer].sort() : []
    : typeof answer === "string" ? [answer] : [];
  const expected = [...question.correct_choice_ids].sort();
  return selected.length === expected.length &&
    expected.every((choiceId, index) => choiceId === selected[index]);
}

function QuizSources({ sources }) {
  if (!sources?.length) return null;
  const pages = [...new Set(sources.map((source) => source.page))].sort((a, b) => a - b);
  return (
    <details className="quiz-sources">
      <summary>
        Source: {sources[0].document_name} · {pages.map((page) => `p. ${page}`).join(", ")}
      </summary>
      {sources.map((source, index) => (
        <blockquote key={`${source.document_id}-${source.page}-${index}`}>
          <strong>Page {source.page}</strong> — {source.snippet}
        </blockquote>
      ))}
    </details>
  );
}

export default function QuizCard({ quizId, quizState, onAnswerChange, onSubmit }) {
  const quiz = quizState?.quiz;
  const answers = quizState?.answers || {};
  const submitted = quizState?.submitted === true;
  const submissionLock = useRef(false);

  useEffect(() => {
    if (!submitted) submissionLock.current = false;
  }, [quizId, submitted]);

  if (!quiz) {
    return (
      <section className="quiz-card quiz-unavailable" aria-label="Interactive quiz">
        <strong>Quiz unavailable</strong>
        <p>This quiz is no longer available in this browser's saved quiz data.</p>
      </section>
    );
  }

  const answeredCount = quiz.questions.filter((question) =>
    question.type === "multiple_select"
      ? Array.isArray(answers[question.id]) && answers[question.id].length > 0
      : typeof answers[question.id] === "string"
  ).length;
  const result = submitted ? gradeQuiz(quiz, answers) : null;

  const submit = () => {
    if (submissionLock.current || !canSubmitQuiz(quiz, quizState)) return;
    submissionLock.current = true;
    onSubmit?.(quizId);
  };

  return (
    <section className="quiz-card" aria-label={`Interactive quiz: ${quiz.title}`}>
      <header className="quiz-header">
        <div>
          <span className="quiz-eyebrow">
            {quiz.source_type === "pdf" ? "PDF-grounded quiz" : "General-knowledge quiz"}
          </span>
          <h2>{quiz.title}</h2>
          <p className="quiz-subject">{quiz.subject}</p>
        </div>
        <div className="quiz-meta" aria-label="Quiz details">
          <span>{quiz.difficulty}</span>
          <span>{quiz.question_count} questions</span>
        </div>
      </header>

      <div className="quiz-progress" aria-live="polite">
        <span>
          {submitted
            ? `Reviewed ${quiz.question_count} of ${quiz.question_count} questions`
            : `${answeredCount} of ${quiz.question_count} answered`}
        </span>
        {!submitted && (
          <div
            className="quiz-progress-track"
            role="progressbar"
            aria-label="Quiz completion"
            aria-valuemin={0}
            aria-valuemax={quiz.question_count}
            aria-valuenow={answeredCount}
          >
            <span style={{ width: `${(answeredCount / quiz.question_count) * 100}%` }} />
          </div>
        )}
      </div>

      {result && (
        <div className="quiz-result" role="status">
          <strong>{result.correct} correct · {result.incorrect} incorrect</strong>
          <span>{result.percentage}%</span>
        </div>
      )}

      <div className="quiz-questions">
        {quiz.questions.map((question, index) => {
          const correct = submitted && questionIsCorrect(question, answers);
          return (
            <fieldset
              key={question.id}
              className={`quiz-question${submitted ? (correct ? " is-correct" : " is-incorrect") : ""}`}
              disabled={submitted}
            >
              <legend>
                <span className="quiz-question-number">{index + 1}</span>
                <span>{question.prompt}</span>
              </legend>
              <div className="quiz-type-label">
                {question.type === "multiple_select"
                  ? "Select all that apply"
                  : question.type === "true_false"
                    ? "True or false"
                    : "Choose one answer"}
              </div>

              <div className="quiz-choices">
                {question.choices.map((choice) => {
                  const selected = choiceIsSelected(question, answers, choice.id);
                  const isCorrectChoice = submitted && question.correct_choice_ids.includes(choice.id);
                  const isWrongSelection = submitted && selected && !isCorrectChoice;
                  const inputType = question.type === "multiple_select" ? "checkbox" : "radio";
                  return (
                    <label
                      key={choice.id}
                      className={`quiz-choice${selected ? " is-selected" : ""}${isCorrectChoice ? " is-correct-choice" : ""}${isWrongSelection ? " is-wrong-choice" : ""}`}
                    >
                      <input
                        type={inputType}
                        name={`quiz-${quiz.quiz_id}-${question.id}`}
                        value={choice.id}
                        checked={selected}
                        disabled={submitted}
                        onChange={() => onAnswerChange?.(quizId, question.id, choice.id)}
                      />
                      <span className="quiz-choice-copy">
                        <span className="quiz-choice-text">{choice.text}</span>
                        {submitted && (
                          <span className="quiz-choice-explanation">
                            {question.choice_explanations[choice.id]}
                          </span>
                        )}
                      </span>
                      {isCorrectChoice && <span className="quiz-answer-label">Correct</span>}
                      {isWrongSelection && <span className="quiz-answer-label">Your choice</span>}
                    </label>
                  );
                })}
              </div>

              {submitted && (
                <div className="quiz-feedback">
                  <strong>{correct ? "Correct" : "Not quite"}</strong>
                  <p>{question.explanation}</p>
                </div>
              )}
              <QuizSources sources={question.sources} />
            </fieldset>
          );
        })}
      </div>

      {!submitted && (
        <footer className="quiz-footer">
          <span>{answeredCount < quiz.question_count ? "Answer every question to submit." : "Ready to check your answers."}</span>
          <button
            type="button"
            className="btn primary"
            disabled={!canSubmitQuiz(quiz, quizState)}
            onClick={submit}
          >
            Submit Quiz
          </button>
        </footer>
      )}
    </section>
  );
}
