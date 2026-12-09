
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

export const clearSession = (id) =>
  request(`/chat/session/${encodeURIComponent(id)}`, { method: "DELETE" });

export const getSessionHistory = (id, documentId) =>
  request(`/chat/session/${encodeURIComponent(id)}?document_id=${encodeURIComponent(documentId)}`);

export function uploadDocument(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    xhr.open("POST", `${API_BASE}/documents`);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        onProgress?.(Math.round((e.loaded / e.total) * 100));
      }
    };

    xhr.onerror = () =>
      reject(new Error("Can't reach the server. Is the backend running?"));

    xhr.onload = () => {
      let data = {};

      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // Ignore invalid JSON.
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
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
