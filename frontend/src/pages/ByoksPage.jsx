import { useEffect, useRef, useState } from "react";

const PROVIDERS = [
  {
    id: "gemini",
    name: "Google Gemini",
    mark: "G",
    description: "Gemini models",
    models: ["Gemini Flash", "Gemini Pro"],
  },
  {
    id: "openai",
    name: "OpenAI",
    mark: "O",
    description: "GPT models",
    models: ["GPT-4o mini", "GPT-4o"],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    mark: "A",
    description: "Claude models",
    models: ["Claude Sonnet", "Claude Haiku"],
  },
  {
    id: "other",
    name: "Other",
    mark: "+",
    description: "Custom provider",
    models: ["Custom model"],
  },
];

export default function ByoksPage() {
  const [providerId, setProviderId] = useState(PROVIDERS[0].id);
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [model, setModel] = useState(PROVIDERS[0].models[0]);
  const [customModel, setCustomModel] = useState("");
  const [status, setStatus] = useState("idle");
  const timerRef = useRef(null);
  const provider = PROVIDERS.find((item) => item.id === providerId);
  const connecting = status === "connecting";

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const chooseProvider = (nextProvider) => {
    setProviderId(nextProvider.id);
    setApiKey("");
    setShowKey(false);
    setModel(nextProvider.models[0]);
    setCustomModel("");
    setStatus("idle");
  };

  const connect = (event) => {
    event.preventDefault();
    window.clearTimeout(timerRef.current);
    setStatus("connecting");
    const hasKey = Boolean(apiKey.trim());
    timerRef.current = window.setTimeout(
      () => setStatus(hasKey ? "success" : "error"),
      1400,
    );
  };

  return (
    <div className="page byoks-page">
      <header className="byoks-heading">
        <div>
          <div className="eyebrow">Bring your own key</div>
          <h1>AI provider setup</h1>
          <p>Choose a provider and preview a connection flow.</p>
        </div>
        <span className="byoks-prototype-badge">UI prototype</span>
      </header>

      <div className="byoks-prototype-note" role="note">
        <span className="byoks-note-mark" aria-hidden="true">i</span>
        <p>
          This is a visual prototype. Keys are not saved or sent, and provider
          connections are simulated locally.
        </p>
      </div>

      <section className="card byoks-card" aria-labelledby="byoks-provider-title">
        <div className="byoks-section-heading">
          <div>
            <span className="eyebrow">Step 1</span>
            <h2 id="byoks-provider-title">Choose a provider</h2>
          </div>
          <span className="byoks-selection-label">Select one</span>
        </div>
        <div className="byoks-provider-grid">
          {PROVIDERS.map((item) => (
            <button
              className={"byoks-provider" + (providerId === item.id ? " selected" : "")}
              type="button"
              key={item.id}
              aria-pressed={providerId === item.id}
              disabled={connecting}
              onClick={() => chooseProvider(item)}
            >
              <span className="byoks-provider-mark" aria-hidden="true">{item.mark}</span>
              <span className="byoks-provider-copy">
                <strong>{item.name}</strong>
                <small>{item.description}</small>
              </span>
              <span className="byoks-provider-check" aria-hidden="true">
                {providerId === item.id ? "✓" : ""}
              </span>
            </button>
          ))}
        </div>
      </section>

      <form className="card byoks-card byoks-form" onSubmit={connect}>
        <div className="byoks-section-heading">
          <div>
            <span className="eyebrow">Step 2</span>
            <h2>Connection details</h2>
          </div>
          <span className="byoks-provider-name">{provider.name}</span>
        </div>

        <div className="byoks-fields">
          <label className="byoks-field" htmlFor="byoks-api-key">
            <span>API key <small>Preview only</small></span>
            <span className="byoks-key-wrap">
              <input
                id="byoks-api-key"
                type={showKey ? "text" : "password"}
                value={apiKey}
                autoComplete="off"
                spellCheck="false"
                placeholder="Enter a key to preview the flow"
                disabled={connecting}
                onChange={(event) => {
                  setApiKey(event.target.value);
                  setStatus("idle");
                }}
              />
              <button
                className="byoks-key-toggle"
                type="button"
                aria-label={showKey ? "Hide API key" : "Show API key"}
                disabled={connecting}
                onClick={() => setShowKey((visible) => !visible)}
              >
                {showKey ? "Hide" : "Show"}
              </button>
            </span>
          </label>

          <label className="byoks-field" htmlFor="byoks-model">
            <span>Model</span>
            <select
              id="byoks-model"
              value={model}
              disabled={connecting}
              onChange={(event) => setModel(event.target.value)}
            >
              {provider.models.map((option) => (
                <option key={option} value={option}>{option}</option>
              ))}
            </select>
          </label>
        </div>

        {providerId === "other" && (
          <label className="byoks-field byoks-custom-model" htmlFor="byoks-custom-model">
            <span>Custom model name</span>
            <input
              id="byoks-custom-model"
              type="text"
              value={customModel}
              placeholder="Enter a model name"
              disabled={connecting}
              onChange={(event) => setCustomModel(event.target.value)}
            />
          </label>
        )}

        <div className="byoks-connect-row">
          <button className="btn primary byoks-connect" type="submit" disabled={connecting}>
            {connecting && <span className="byoks-spinner" aria-hidden="true" />}
            {connecting ? "Scanning…" : "Connect"}
          </button>
          <span className="byoks-local-hint">No network connection will be made.</span>
        </div>

        {status !== "idle" && (
          <div
            className={"byoks-status " + status}
            role="status"
            aria-live="polite"
            aria-busy={connecting}
          >
            {connecting ? (
              <>
                <span className="byoks-status-icon byoks-spinner" aria-hidden="true" />
                <span>
                  <strong>Scanning connection</strong>
                  <small>Running a local-only preview…</small>
                </span>
                <span className="byoks-scan-line" aria-hidden="true" />
              </>
            ) : status === "success" ? (
              <>
                <span className="byoks-status-icon" aria-hidden="true">✓</span>
                <span>
                  <strong>Simulated connection successful</strong>
                  <small>No key was validated or sent.</small>
                </span>
              </>
            ) : (
              <>
                <span className="byoks-status-icon" aria-hidden="true">!</span>
                <span>
                  <strong>Demo error: no key entered</strong>
                  <small>Add any text to preview success. No key is validated.</small>
                </span>
              </>
            )}
          </div>
        )}
      </form>
    </div>
  );
}
