import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./createTestServer.js";

const server = await createTestServer();
const originalFetch = globalThis.fetch;
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem() {} },
});

try {
  const api = await server.ssrLoadModule("/src/api.js");
  const { createGuestSessionGuard } = await server.ssrLoadModule(
    "/src/guestApiSession.js",
  );
  const { default: App } = await server.ssrLoadModule("/src/App.jsx");
  const { default: ChatPage } = await server.ssrLoadModule("/src/pages/ChatPage.jsx");
  let protectedBootstrapCalls = 0;
  const accountGuard = createGuestSessionGuard({
    supabaseConfigured: true,
    supabaseClientProvider: async () => ({
      auth: {
        async getSession() {
          return { data: { session: { user: { id: "account-1" } } }, error: null };
        },
      },
    }),
    fetchImpl: async () => {
      protectedBootstrapCalls += 1;
      return { ok: true };
    },
  });
  await assert.rejects(
    accountGuard(),
    /Account data is not available yet/,
  );
  assert.equal(protectedBootstrapCalls, 0);

  const unavailableAuthGuard = createGuestSessionGuard({
    supabaseConfigured: true,
    supabaseClientProvider: async () => ({
      auth: {
        async getSession() {
          return { data: { session: null }, error: new Error("storage unavailable") };
        },
      },
    }),
    fetchImpl: async () => {
      protectedBootstrapCalls += 1;
      return { ok: true };
    },
  });
  await assert.rejects(
    unavailableAuthGuard(),
    /Could not verify your account session/,
  );
  assert.equal(protectedBootstrapCalls, 0);

  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => ({ answer: "Answer from API" }) };
  };

  const normalPayload = {
    document_id: "doc-1",
    question: "Summarize this document",
    session_id: "session-1",
    request_id: "request-1",
    top_k: 4,
  };
  await api.sendMessage("normal", normalPayload);
  assert.equal(requests[0].url, "/api/guest/session");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.credentials, "include");
  assert.equal(requests[1].url, "/api/chat");
  assert.equal(requests[1].options.credentials, "include");
  assert.deepEqual(JSON.parse(requests[1].options.body), normalPayload);

  const priorMessages = [
    { role: "notice", text: "not history" },
    ...Array.from({ length: 22 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      text: `message ${index}`,
    })),
    { role: "error", text: "not history" },
  ];
  const agentPayload = api.createAgentPayload(
    "Follow-up question",
    priorMessages,
    "doc-1",
  );
  assert.deepEqual(agentPayload, {
    question: "Follow-up question",
    history: Array.from({ length: 20 }, (_, offset) => {
      const index = offset + 2;
      return {
        role: index % 2 ? "assistant" : "user",
        content: `message ${index}`,
      };
    }),
    document_id: "doc-1",
  });
  assert.equal("message" in agentPayload, false);

  await api.sendMessage("agent", agentPayload);
  assert.equal(requests[2].url, "/api/agent");
  assert.deepEqual(JSON.parse(requests[2].options.body), agentPayload);

  const generalPayload = api.createAgentPayload("What is Python?", []);
  assert.deepEqual(generalPayload, { question: "What is Python?", history: [] });

  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    json: async () => ({ detail: "Agent unavailable" }),
  });
  await assert.rejects(
    api.sendMessage("agent", generalPayload),
    /Agent unavailable/,
  );
  await assert.rejects(
    api.sendMessage("normal", normalPayload),
    /Agent unavailable/,
  );
  assert.throws(
    () => api.sendMessage("unknown", {}),
    /Unknown chat mode/,
  );

  const commonProps = {
    documents: [],
    activeDoc: null,
    uploads: [],
    messages: [],
    uploadFile() {},
    dismissUpload() {},
    selectDocument() {},
    sending: false,
    historyLoading: false,
    clearing: false,
    onModeChange() {},
    onAsk() {},
    onClear() {},
    onGoDocuments() {},
  };
  const normalHtml = renderToStaticMarkup(
    React.createElement(ChatPage, {
      ...commonProps,
      messages: [{ role: "assistant", text: "Normal answer", sources: [] }],
    }),
  );
  assert.match(normalHtml, /Normal Chat<\/button>/);
  assert.match(normalHtml, /aria-pressed="true"[^>]*>Normal Chat<\/button>/);
  assert.match(normalHtml, /<textarea[^>]*disabled=""/);
  assert.match(normalHtml, /Normal answer/);

  const defaultAppHtml = renderToStaticMarkup(React.createElement(App));
  assert.match(defaultAppHtml, /aria-pressed="true"[^>]*>Normal Chat<\/button>/);
  assert.match(defaultAppHtml, /aria-pressed="false"[^>]*>Agent Mode<\/button>/);
  assert.match(defaultAppHtml, /class="quiz-page-host"/);
  assert.match(defaultAppHtml, /Quiz<\/span>/);

  const agentHtml = renderToStaticMarkup(
    React.createElement(ChatPage, {
      ...commonProps,
      mode: "agent",
      messages: [{ role: "assistant", text: "Agent answer", sources: [] }],
    }),
  );
  assert.match(agentHtml, /aria-pressed="true"[^>]*>Agent Mode<\/button>/);
  assert.match(agentHtml, /<textarea(?![^>]*disabled)/);
  assert.match(agentHtml, /Agent answer/);
  assert.match(agentHtml, /Ask a general question or select a ready PDF/);

  const normalLoadingHtml = renderToStaticMarkup(
    React.createElement(ChatPage, {
      ...commonProps,
      sending: true,
      messages: [{ role: "error", text: "Chat request failed", retry: "Try again" }],
    }),
  );
  assert.match(normalLoadingHtml, /Searching the document and thinking/);
  assert.match(normalLoadingHtml, /Chat request failed/);
  assert.match(normalLoadingHtml, /Try again/);

  const loadingHtml = renderToStaticMarkup(
    React.createElement(ChatPage, {
      ...commonProps,
      mode: "agent",
      sending: true,
      messages: [{ role: "error", text: "Agent request failed", retry: "Try again" }],
    }),
  );
  assert.match(loadingHtml, /Agent Mode is thinking/);
  assert.match(loadingHtml, /Agent request failed/);
  assert.match(loadingHtml, /Try again/);

  console.log("Chat mode API routing, payload, response, loading, and error checks passed.");
} finally {
  globalThis.fetch = originalFetch;
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  } else {
    delete globalThis.localStorage;
  }
  await server.close();
}
