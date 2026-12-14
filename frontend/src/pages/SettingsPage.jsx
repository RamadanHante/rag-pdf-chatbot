import { useEffect, useState } from "react";
import { getSettings } from "../api.js";

export default function SettingsPage({
  topK,
  onTopK,
  onNextBackground,
  onNextColor,
  onResetAppearance,
}) {
  const [cfg, setCfg] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    getSettings().then(setCfg).catch((e) => setError(e.message));
  }, []);

  const effective = topK || cfg?.top_k || 5;

  return (
    <div className="page">
      <h1>Settings</h1>
      {error && <div className="banner err">{error}</div>}

      <h2>Appearance</h2>
      <div className="card appearance-card">
        <section className="appearance-mode">
          <h3>Dark Mode</h3>
          <div className="appearance-buttons">
            <button type="button" className="btn" onClick={() => onNextBackground("dark")}>
              DarkMode B_G
            </button>
            <button type="button" className="btn" onClick={() => onNextColor("dark")}>
              DarkMode Color
            </button>
            <button type="button" className="btn" onClick={() => onResetAppearance("dark")}>
              Back_DM
            </button>
          </div>
        </section>
        <section className="appearance-mode">
          <h3>Light Mode</h3>
          <div className="appearance-buttons">
            <button type="button" className="btn" onClick={() => onNextBackground("light")}>
              LightMode B_G
            </button>
            <button type="button" className="btn" onClick={() => onNextColor("light")}>
              LightMode Color
            </button>
            <button type="button" className="btn" onClick={() => onResetAppearance("light")}>
              Back_LM
            </button>
          </div>
        </section>
      </div>

      <h2>Search</h2>
      <div className="card">
        <label htmlFor="topk">
          Passages retrieved per question (Top-K): <strong>{effective}</strong>
        </label>
        <input
          id="topk"
          type="range"
          min="1"
          max="15"
          value={effective}
          onChange={(e) => onTopK(Number(e.target.value))}
        />
        <div className="muted small">
          Higher values give the model more context but cost more per question. Saved in this browser.
        </div>
      </div>

      <h2>Server configuration</h2>
      <div className="card">
        {!cfg ? (
          <p className="muted">Loading…</p>
        ) : (
          <table className="kv">
            <tbody>
              <tr><td>Answer provider</td><td>{cfg.llm_provider}</td></tr>
              <tr><td>Model</td><td>{cfg.llm_model}</td></tr>
              <tr><td>API key</td><td>{cfg.llm_configured ? "Configured on server" : "Missing — set the key in backend/.env"}</td></tr>
              <tr><td>Embedding provider</td><td>{cfg.embedding_provider}</td></tr>
              <tr><td>Chunk size / overlap</td><td>{cfg.chunk_size} / {cfg.chunk_overlap} characters</td></tr>
              <tr><td>Max upload size</td><td>{cfg.max_upload_mb} MB</td></tr>
            </tbody>
          </table>
        )}
        <div className="muted small">
          These values are set in <code>backend/.env</code> and applied when the backend restarts.
          Secrets are never shown here.
        </div>
      </div>
    </div>
  );
}
