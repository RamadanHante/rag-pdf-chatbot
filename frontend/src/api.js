
const API_BASE = `${(import.meta.env.VITE_API_URL || "").replace(/\/$/, "")}/api`;

async function request(path, options = {}) {
  let res;

  try {
    res = await fetch(`${API_BASE}${path}`, {
      headers: options.body
        ? { "Content-Type": "application/json" }
        : undefined,
      ...options,
    });
  } catch {
    throw new Error("Can't reach the server. Is the backend running?");
  }

  if (!res.ok) {
    let message = `Something went wrong (error ${res.status}).`;

    try {
      const data = await res.json();
      if (typeof data.detail === "string") message = data.detail;
      else if (Array.isArray(data.detail)) {
        message = "Please check your input and try again.";
      }
    } catch {
      // Keep default message.
    }

    throw new Error(message);
  }

  return res.json();
}

export const getHealth = () => request("/health");
export const getSettings = () => request("/settings");
export const listDocuments = () => request("/documents");
export const deleteDocument = (id) =>
  request(`/documents/${id}`, { method: "DELETE" });

export const sendChat = (payload) =>
  request("/chat", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const sendAgent = (payload) =>
  request("/agent", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const generateCode = (payload) =>
  request("/code", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const improveCode = (payload) =>
  request("/code/improve", {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const sendQuiz = (payload, selectedDocumentId = null) => {
  const headers = { "Content-Type": "application/json" };
  if (payload?.source === "selected_pdf") {
    if (typeof selectedDocumentId !== "string" || !selectedDocumentId.trim()) {
      throw new Error("Select a ready PDF before generating a quiz.");
    }
    headers["X-Selected-Document-ID"] = selectedDocumentId.trim();
  }

  return request("/quiz", {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
};

export const sendMessage = (mode, payload) => {
  if (mode === "normal") return sendChat(payload);
  if (mode === "agent") return sendAgent(payload);
  throw new Error(`Unknown chat mode: ${mode}`);
};

export const createAgentPayload = (question, messages = [], documentId = null) => ({
  question,
  history: messages
    .filter(
      (message) =>
        (message.role === "user" || message.role === "assistant") &&
        typeof message.text === "string" &&
        message.text.trim()
    )
    .slice(-20)
    .map(({ role, text }) => ({ role, content: text })),
  ...(documentId ? { document_id: documentId } : {}),
});

export const clearSession = (id) =>
  request(`/chat/session/${encodeURIComponent(id)}`, { method: "DELETE" });

export const getSessionHistory = (id, documentId) =>
  request(`/chat/session/${encodeURIComponent(id)}?document_id=${encodeURIComponent(documentId)}`);

export function uploadDocument(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    xhr.open("POST", `${API_BASE}/documents`);
    xhr.timeout = 300000;

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        onProgress?.(Math.round((e.loaded / e.total) * 100));
      }
    };

    xhr.onerror = () =>
      reject(new Error("The upload connection was interrupted. Check your connection and try again."));
    xhr.ontimeout = () =>
      reject(new Error("The upload timed out before it was confirmed. Check the document list before retrying."));
    xhr.onabort = () => reject(new Error("The upload was cancelled."));

    xhr.onload = () => {
      let data;

      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        if (data && typeof data === "object" && typeof data.id === "string") {
          resolve(data);
        } else {
          reject(new Error("The server returned an invalid upload response. Check the document list before retrying."));
        }
      } else {
        reject(
          new Error(
            typeof data.detail === "string"
              ? data.detail
              : `Upload failed (error ${xhr.status}).`
          )
        );
      }
    };

    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
}
