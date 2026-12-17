import assert from "node:assert/strict";
import {
  readAgentConversations,
  writeAgentConversations,
} from "../src/agentConversationStorage.js";

const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  },
});

const conversations = {
  __general__: [
    { role: "user", text: "General question" },
    { role: "assistant", text: "General answer" },
  ],
  "document-1": [
    { role: "user", text: "Document question" },
    {
      role: "assistant",
      text: "Document answer",
      sources: [
        {
          type: "web",
          citation_id: "S1",
          title: "Release notes",
          url: "https://docs.example.com/releases",
          hostname: "docs.example.com",
          snippet: "A current release note.",
        },
      ],
    },
    {
      role: "error",
      text: "Request failed",
      retry: "Try again",
      requestId: "request-1",
    },
  ],
  "document-2": [{ role: "user", text: "Another document question" }],
};

assert.deepEqual(readAgentConversations(), {});
writeAgentConversations(conversations);
assert.deepEqual(readAgentConversations(), conversations);

storage.set("agentConversations", "{invalid json");
assert.deepEqual(readAgentConversations(), {});

storage.set(
  "agentConversations",
  JSON.stringify({
    __general__: [
      { role: "user", text: "Keep valid message" },
      { role: "assistant", text: 42 },
      { role: "quiz", quizId: "obsolete-quiz" },
      null,
    ],
    "document-1": "invalid message list",
  })
);
assert.deepEqual(readAgentConversations(), {
  __general__: [{ role: "user", text: "Keep valid message" }],
  "document-1": [],
});

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  get() {
    throw new Error("Storage unavailable");
  },
});
assert.deepEqual(readAgentConversations(), {});
assert.doesNotThrow(() => writeAgentConversations(conversations));

console.log("Agent conversation persistence and corrupted-storage checks passed.");
