
import {
  ensureGuestSession,
  markGuestSessionUnavailable,
} from "./guestApiSession.js";
import {
  getSupabaseClient,
  isSupabaseConfigured,
} from "./auth/supabaseClient.js";
import { isExplicitGuestMode } from "./auth/selectedMode.js";
import { API_BASE_URL } from "./config.js";

function accountPath(path) {
  const [pathname, search = ""] = path.split("?", 2);
  if (pathname === "/documents") return `/account/documents${search ? `?${search}` : ""}`;
  if (pathname.startsWith("/documents/")) {
    return `/account${pathname}${search ? `?${search}` : ""}`;
  }
  if (pathname === "/chat" || pathname === "/chat/conversation") {
    return `/account${pathname}${search ? `?${search}` : ""}`;
  }
  if (pathname.startsWith("/chat/session/")) {
    return `/account${pathname}${search ? `?${search}` : ""}`;
  }
  if (pathname === "/agent" || pathname === "/agent/session" || pathname.startsWith("/agent/session/")) {
    return `/account${pathname}${search ? `?${search}` : ""}`;
  }
  if (pathname === "/preferences" || pathname === "/import-jobs") {
    return `/account${pathname}${search ? `?${search}` : ""}`;
  }
  if (pathname === "/quiz") return "/account/quiz";
  if (pathname === "/code") return "/account/code";
  if (pathname === "/code/improve") return "/account/code/improve";
  throw new Error(
    "This server-backed feature is not available in account mode yet. Sign out to use guest data.",
  );
}

async function activeAccountSession() {
  if (!isSupabaseConfigured || isExplicitGuestMode()) return null;
  let client;
  try {
    client = await getSupabaseClient();
    const { data, error } = await client.auth.getSession();
    if (error) {
      throw new Error("Could not verify the account session.");
    }
    return data?.session || null;
  } catch {
    throw new Error(
      "Could not verify your account session. Guest requests are blocked; retry or explicitly continue as a guest.",
    );
  }
}

async function request(path, options = {}) {
  const { expectedAccountId, ...fetchOptions } = options;
  const isPublic = path === "/health" || path === "/settings";
  let targetPath = path;
  let accountSession = null;
  if (!isPublic) {
    accountSession = await activeAccountSession();
    if (
      expectedAccountId &&
      (!accountSession || accountSession.user?.id !== expectedAccountId)
    ) {
      throw new Error("The signed-in account changed. Retry the request from the current account.");
    }
    if (accountSession) {
      targetPath = accountPath(path);
      const apiOrigin = new URL(API_BASE_URL, window.location.origin).origin;
      if (apiOrigin !== window.location.origin) {
        throw new Error("Account requests require the configured same-origin API.");
      }
    } else {
      await ensureGuestSession();
    }
  }

  let res;
  try {
    const headers = {
      ...(fetchOptions.body ? { "Content-Type": "application/json" } : {}),
      ...(fetchOptions.headers || {}),
      ...(accountSession
        ? { Authorization: `Bearer ${accountSession.access_token}` }
        : {}),
    };
    res = await fetch(`${API_BASE_URL}${targetPath}`, {
      ...fetchOptions,
      headers,
      credentials: accountSession ? "omit" : "include",
    });
  } catch {
    throw new Error("Can't reach the server. Is the backend running?");
  }

  if (!res.ok) {
    let message = `Something went wrong (error ${res.status}).`;

    try {
      const data = await res.json();
      if (typeof data.detail === "string") {
        message = data.detail;
        markGuestSessionUnavailable(
          res.status,
          message,
          !isPublic && !accountSession,
        );
      }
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
export const listDocuments = (expectedAccountId) =>
  request("/documents", { expectedAccountId });
export const deleteDocument = (id, expectedAccountId) =>
  request(`/documents/${id}`, { method: "DELETE", expectedAccountId });

export const sendChat = (payload, expectedAccountId) =>
  request("/chat", {
    method: "POST",
    body: JSON.stringify(payload),
    expectedAccountId,
  });

export const sendAgent = (payload, expectedAccountId) =>
  request("/agent", {
    method: "POST",
    body: JSON.stringify(payload),
    expectedAccountId,
  });

export const generateCode = (payload, expectedAccountId) =>
  request("/code", {
    method: "POST",
    body: JSON.stringify(payload),
    expectedAccountId,
  });

export const improveCode = (payload, expectedAccountId) =>
  request("/code/improve", {
    method: "POST",
    body: JSON.stringify(payload),
    expectedAccountId,
  });

export const sendQuiz = (payload, selectedDocumentId = null, expectedAccountId) => {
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
    expectedAccountId,
  });
};

export const sendMessage = (mode, payload, expectedAccountId) => {
  if (mode === "normal") return sendChat(payload, expectedAccountId);
  if (mode === "agent") return sendAgent(payload, expectedAccountId);
  throw new Error(`Unknown chat mode: ${mode}`);
};

export const clearSession = (id, expectedAccountId) =>
  request(`/chat/session/${encodeURIComponent(id)}`, { method: "DELETE", expectedAccountId });

export const getSessionHistory = (id, documentId, expectedAccountId) =>
  request(`/chat/session/${encodeURIComponent(id)}?document_id=${encodeURIComponent(documentId)}`, { expectedAccountId });

export const getAccountChatConversation = (documentId, expectedAccountId) =>
  request(`/chat/conversation?document_id=${encodeURIComponent(documentId)}`, { expectedAccountId });

export const getAgentSession = (documentId = null, expectedAccountId) =>
  request(`/agent/session${documentId ? `?document_id=${encodeURIComponent(documentId)}` : ""}`, { expectedAccountId });

export const clearAgentSession = (id, expectedAccountId) =>
  request(`/agent/session/${encodeURIComponent(id)}`, { method: "DELETE", expectedAccountId });

export const retryDocument = (id, expectedAccountId) =>
  request(`/documents/${encodeURIComponent(id)}/retry`, { method: "POST", expectedAccountId });

export const saveImportJob = async (payload, expectedAccountId) => {
  return request("/import-jobs", {
    method: "POST",
    body: JSON.stringify(payload),
    expectedAccountId,
  });
};

export const createAgentPayload = (
  question,
  messages = [],
  documentId = null,
  sessionId = null,
  requestId = null,
  accountMode = false,
) => ({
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
  ...(sessionId ? { session_id: sessionId } : {}),
  ...(accountMode && requestId ? { request_id: requestId } : {}),
});

function createRequestUuid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function accountUploadKey(file) {
  let fingerprint = `${file.name}:${file.size}:${file.lastModified}`;
  if (crypto.subtle && typeof file.arrayBuffer === "function") {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    fingerprint = [...new Uint8Array(digest)]
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("");
  }
  const storageKey = `documind-account-upload:${fingerprint}`;
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) return { key: saved, storageKey };
    const key = createRequestUuid();
    localStorage.setItem(storageKey, key);
    return { key, storageKey };
  } catch {
    return { key: createRequestUuid(), storageKey: null };
  }
}

export async function uploadDocument(file, onProgress, expectedAccountId) {
  const accountSession = await activeAccountSession();
  if (
    expectedAccountId &&
    (!accountSession || accountSession.user?.id !== expectedAccountId)
  ) {
    throw new Error("The signed-in account changed. Retry the upload from the current account.");
  }
  if (accountSession) {
    const apiOrigin = new URL(API_BASE_URL, window.location.origin).origin;
    if (apiOrigin !== window.location.origin) {
      throw new Error("Account requests require the configured same-origin API.");
    }
  } else {
    await ensureGuestSession();
  }
  const uploadKey = accountSession ? await accountUploadKey(file) : null;

  if (accountSession) {
    const form = new FormData();
    form.append("file", file);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 300000);
    let response;
    try {
      response = await fetch(`${API_BASE_URL}/account/documents`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accountSession.access_token}`,
          "Idempotency-Key": uploadKey.key,
        },
        body: form,
        credentials: "omit",
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error("The upload timed out before it was confirmed. Check the document list before retrying.");
      }
      throw new Error("The upload connection was interrupted. Check your connection and try again.");
    } finally {
      clearTimeout(timeout);
    }

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      markGuestSessionUnavailable(response.status, data?.detail, false);
      throw new Error(
        typeof data?.detail === "string"
          ? data.detail
          : `Upload failed (error ${response.status}).`,
      );
    }
    if (!data || typeof data.id !== "string") {
      throw new Error("The server returned an invalid upload response. Check the document list before retrying.");
    }
    if (uploadKey.storageKey) {
      try {
        localStorage.removeItem(uploadKey.storageKey);
      } catch {
        // Keep the key so the confirmed upload can be retried idempotently.
      }
    }
    onProgress?.(100);
    return data;
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    xhr.open("POST", `${API_BASE_URL}/documents`);
    xhr.withCredentials = true;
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
          if (uploadKey?.storageKey) {
            try {
              localStorage.removeItem(uploadKey.storageKey);
            } catch {
              // Keep the key so the confirmed upload can be retried idempotently.
            }
          }
          resolve(data);
        } else {
          reject(new Error("The server returned an invalid upload response. Check the document list before retrying."));
        }
      } else {
        markGuestSessionUnavailable(
          xhr.status,
          data?.detail,
          true,
        );
        reject(
          new Error(
            typeof data?.detail === "string"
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
