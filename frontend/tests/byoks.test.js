import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./createTestServer.js";

const server = await createTestServer();
const originalFetch = globalThis.fetch;
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let fetchCalls = 0;
globalThis.fetch = async () => {
  fetchCalls += 1;
  throw new Error("BYOKS prototype must not make requests.");
};
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem() {} },
});

try {
  const { default: Sidebar } = await server.ssrLoadModule(
    "/src/components/Sidebar.jsx",
  );
  const { default: ByoksPage } = await server.ssrLoadModule(
    "/src/pages/ByoksPage.jsx",
  );

  const sidebarHtml = renderToStaticMarkup(
    React.createElement(Sidebar, {
      page: "byoks",
      onNavigate() {},
      health: { llm_configured: true },
      open: false,
    }),
  );
  const libraryIndex = sidebarHtml.indexOf(">Library</span>");
  const byoksIndex = sidebarHtml.indexOf(">BYOKS</span>");
  const documentsIndex = sidebarHtml.indexOf(">Documents</span>");
  assert.ok(libraryIndex >= 0);
  assert.ok(byoksIndex > libraryIndex);
  assert.ok(documentsIndex > byoksIndex);
  assert.match(sidebarHtml, /nav-item active[^>]*>[\s\S]*?BYOKS/);

  const pageHtml = renderToStaticMarkup(React.createElement(ByoksPage));
  for (const provider of ["Google Gemini", "OpenAI", "Anthropic", "Other"]) {
    assert.ok(pageHtml.includes(provider), `${provider} provider is visible`);
  }
  assert.match(pageHtml, /type="password"/);
  assert.match(pageHtml, /aria-label="Show API key"/);
  assert.match(pageHtml, /id="byoks-model"/);
  assert.match(pageHtml, />Connect<\/button>/);
  assert.match(pageHtml, /UI prototype/);
  assert.match(pageHtml, /Keys are not saved or sent/);
  assert.equal(fetchCalls, 0);

  console.log("BYOKS navigation, provider controls, and UI-only rendering checks passed.");
} finally {
  globalThis.fetch = originalFetch;
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  } else {
    delete globalThis.localStorage;
  }
  await server.close();
}
