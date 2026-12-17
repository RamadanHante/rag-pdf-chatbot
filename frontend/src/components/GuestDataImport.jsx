import { useEffect, useRef, useState } from "react";
import * as api from "../api.js";
import { loadGuestCodeProjects, saveCodeProject } from "../services/codeProjectStorage.js";
import { loadGuestQuizzes, saveQuiz } from "../services/quizStorage.js";

function createUuid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function importQuizId(accountId, sourceId) {
  const key = `documind-import-quiz-id:${accountId}:${sourceId}`;
  const saved = localStorage.getItem(key);
  if (saved) return saved;
  const id = createUuid();
  localStorage.setItem(key, id);
  return id;
}

function accountQuizSnapshot(record, accountId) {
  return {
    ...record,
    id: importQuizId(accountId, record.id),
    documentId: null,
    importNote: record.documentId
      ? "Imported as a quiz snapshot; its original guest PDF was not imported."
      : undefined,
  };
}

export default function GuestDataImport({ onClose, accountId }) {
  const [quizzes, setQuizzes] = useState([]);
  const [projects, setProjects] = useState([]);
  const [selected, setSelected] = useState({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState({ completed: 0, total: 0 });
  const [errors, setErrors] = useState([]);
  const [message, setMessage] = useState("");
  const jobKey = useRef(createUuid());

  useEffect(() => {
    let active = true;
    Promise.all([loadGuestQuizzes(), loadGuestCodeProjects()])
      .then(([savedQuizzes, savedProjects]) => {
        if (!active) return;
        setQuizzes(Array.isArray(savedQuizzes) ? savedQuizzes : []);
        setProjects(Array.isArray(savedProjects) ? savedProjects : []);
      })
      .catch((error) => {
        if (active) setErrors([error.message || "Guest data could not be previewed."]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const availableItems = [
    ...quizzes.map((record) => ({ kind: "quiz", record, key: `quiz:${record.id}` })),
    ...projects.map((record) => ({ kind: "project", record, key: `project:${record.id}` })),
  ];
  const selectedItems = availableItems.filter((item) => selected[item.key]);

  const toggle = (key) => {
    setSelected((previous) => ({ ...previous, [key]: !previous[key] }));
  };

  const importSelected = async () => {
    if (!selectedItems.length || busy) return;
    setBusy(true);
    setMessage("");
    setErrors([]);
    setProgress({ completed: 0, total: selectedItems.length });
    const failures = [];
    const imported = [];
    try {
      await api.saveImportJob({
        idempotency_key: jobKey.current,
        status: "processing",
        result: { total: selectedItems.length, completed: 0 },
      }, accountId);
      for (let index = 0; index < selectedItems.length; index += 1) {
        const item = selectedItems[index];
        try {
          if (item.kind === "quiz") {
            await saveQuiz(accountQuizSnapshot(item.record, accountId), accountId);
          } else {
            await saveCodeProject(item.record, accountId);
          }
          imported.push(item.key);
        } catch (error) {
          failures.push(`${item.record.title || item.record.name || item.kind}: ${error.message}`);
        }
        const completed = index + 1;
        setProgress({ completed, total: selectedItems.length });
        await api.saveImportJob({
          idempotency_key: jobKey.current,
          status: completed === selectedItems.length
            ? failures.length ? "failed" : "completed"
            : "processing",
          result: { total: selectedItems.length, completed, imported, failures },
        }, accountId);
      }
      if (failures.length) {
        setErrors(failures);
        setMessage("Some items could not be imported. Retry to safely continue; completed items are idempotent.");
      } else {
        setMessage(`${imported.length} item${imported.length === 1 ? "" : "s"} imported. Guest originals remain on this device.`);
        setSelected({});
        jobKey.current = createUuid();
      }
    } catch (error) {
      setErrors([error.message || "Import progress could not be saved."]);
      setMessage("Some data may already have been imported. Retry is safe and will not create duplicates.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="guest-import-panel" aria-label="Import guest data">
      <header className="account-panel-header">
        <div>
          <span className="eyebrow">Guest data import</span>
          <h3>Preview and select data</h3>
        </div>
        <button className="icon-btn" type="button" aria-label="Close import panel" onClick={onClose}>×</button>
      </header>
      {loading ? (
        <p role="status">Reading guest data from this browser…</p>
      ) : (
        <>
          <p className="muted small">
            Select quiz and Coder records to copy to this account. The originals are never removed.
          </p>
          {!availableItems.length ? (
            <p className="muted">No guest quizzes or Coder projects were found on this device.</p>
          ) : (
            <ul className="guest-import-list">
              {availableItems.map(({ kind, record, key }) => (
                <li key={key}>
                  <label>
                    <input
                      type="checkbox"
                      checked={Boolean(selected[key])}
                      disabled={busy}
                      onChange={() => toggle(key)}
                    />
                    <span>
                      <strong>{record.title || record.name || "Untitled"}</strong>
                      <small>{kind === "quiz" ? "Quiz" : `Coder · ${record.language}`}</small>
                      {kind === "quiz" && record.documentId && (
                        <small>PDF quiz snapshot; the guest PDF will not be linked.</small>
                      )}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <div className="account-message">
            <p><strong>PDFs:</strong> re-upload the original PDF while signed in; ownerless guest server files cannot be claimed.</p>
            <p><strong>Chat:</strong> chat history is not available for import because the existing guest history has no verified portable ownership bundle.</p>
          </div>
          {busy && (
            <p role="status">
              Importing {progress.completed} of {progress.total}…
            </p>
          )}
          <button
            className="btn primary"
            type="button"
            disabled={busy || loading || selectedItems.length === 0}
            onClick={importSelected}
          >
            {busy ? "Importing…" : `Import selected (${selectedItems.length})`}
          </button>
        </>
      )}
      {errors.map((error, index) => (
        <p className="account-feedback error" role="alert" key={`${index}:${error}`}>{error}</p>
      ))}
      {message && <p className="account-feedback success" role="status">{message}</p>}
    </section>
  );
}
