import { useState } from "react";
import { getQuizRequestError } from "../quizLogic.js";

export default function QuizGenerator({
  activeDoc,
  loading = false,
  error = "",
  onGenerate = () => {},
  onRetry = () => {},
}) {
  const [source, setSource] = useState("general");
  const [topic, setTopic] = useState("");
  const [questionCount, setQuestionCount] = useState(5);
  const [difficulty, setDifficulty] = useState("medium");
  const requestError = getQuizRequestError(source, topic, activeDoc);

  const submit = (event) => {
    event.preventDefault();
    if (loading || requestError) return;
    onGenerate({
      source,
      ...(topic.trim() ? { topic: topic.trim() } : {}),
      question_count: Number(questionCount),
      difficulty,
    });
  };

  return (
    <section className="quiz-generator" aria-labelledby="quiz-generator-title">
      <div className="quiz-generator-heading">
        <div>
          <span className="eyebrow">Interactive quiz</span>
          <h2 id="quiz-generator-title">Build a quiz</h2>
        </div>
        {source === "selected_pdf" && activeDoc?.status === "ready" && (
          <span className="quiz-document-name" title={activeDoc.name}>{activeDoc.name}</span>
        )}
      </div>
      <form className="quiz-form" onSubmit={submit}>
        <label>
          Quiz source
          <select value={source} onChange={(event) => setSource(event.target.value)}>
            <option value="general">General knowledge</option>
            <option value="selected_pdf">Selected PDF</option>
          </select>
        </label>
        <label className="quiz-topic-field">
          Topic {source === "general" ? "(required)" : "(optional)"}
          <input
            value={topic}
            maxLength={200}
            placeholder={source === "general" ? "e.g. The solar system" : "Focus on a topic (optional)"}
            onChange={(event) => setTopic(event.target.value)}
          />
        </label>
        <label>
          Questions
          <select value={questionCount} onChange={(event) => setQuestionCount(event.target.value)}>
            {Array.from({ length: 8 }, (_, index) => index + 3).map((count) => (
              <option key={count} value={count}>{count}</option>
            ))}
          </select>
        </label>
        <label>
          Difficulty
          <select value={difficulty} onChange={(event) => setDifficulty(event.target.value)}>
            <option value="easy">Easy</option>
            <option value="medium">Medium</option>
            <option value="hard">Hard</option>
          </select>
        </label>
        {requestError && <p className="quiz-hint" role="status">{requestError}</p>}
        {error && (
          <div className="quiz-error" role="alert">
            <span>{error}</span>
            <button className="btn small-btn" type="button" disabled={loading} onClick={onRetry}>
              Retry generation
            </button>
          </div>
        )}
        <button className="btn primary quiz-generate" type="submit" disabled={loading || Boolean(requestError)}>
          {loading ? "Generating quiz…" : "Generate quiz"}
        </button>
      </form>
    </section>
  );
}
