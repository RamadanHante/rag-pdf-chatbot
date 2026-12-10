import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const markdown = [
  "## Main topic",
  "",
  "A **bold term**, *italic phrase*, and ***bold italic*** are formatted.",
  "Line two uses a soft line break.",
  "",
  "1. First section",
  "2. Second section",
  "   - Supporting detail",
  "     - Nested detail",
  "",
  "> A quoted point.",
  "",
  "| Term | Meaning |",
  "| --- | --- |",
  "| RAG | Retrieval augmented generation |",
  "",
  "Inline `code` and:",
  "",
  "```js",
  "const safe = true;",
  "```",
  "",
  String.raw`\*literal asterisks\*`,
  "",
  "<img src=x onerror=alert(1)>",
  "",
  "[unsafe link](javascript:alert(1))",
].join("\n");

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
});

try {
  const { default: ChatPage } = await server.ssrLoadModule("/src/pages/ChatPage.jsx");
  const commonProps = {
    documents: [],
    activeDoc: null,
    uploads: [],
    uploadFile() {},
    dismissUpload() {},
    selectDocument() {},
    sending: false,
    historyLoading: false,
    clearing: false,
    onAsk() {},
    onClear() {},
    onGoDocuments() {},
  };
  const messages = [
    {
      role: "assistant",
      text: markdown,
      sources: [{
        document_id: "doc-1",
        document_name: "Guide.pdf",
        page: 7,
        snippet: "Citation excerpt",
      }],
    },
    { role: "assistant", text: "A normal conversational answer.", sources: [] },
    { role: "user", text: "Keep **user text** plain.", sources: [] },
  ];
  const html = renderToStaticMarkup(
    React.createElement(ChatPage, { ...commonProps, messages }),
  );

  for (const [label, pattern] of [
    ["heading", /<h2>Main topic<\/h2>/],
    ["bold", /<strong>bold term<\/strong>/],
    ["italic", /<em>italic phrase<\/em>/],
    ["bold italic", /<em><strong>bold italic<\/strong><\/em>/],
    ["soft line break", /<br\s*\/>\s*\n?Line two uses a soft line break\./],
    ["numbered list", /<ol>/],
    ["nested bullets", /<ul>[\s\S]*<ul>/],
    ["blockquote", /<blockquote>/],
    ["table", /<table>/],
    ["inline code", /<code>code<\/code>/],
    ["code block", /<pre><code/],
    ["escaped asterisks stay literal", /\*literal asterisks\*/],
    ["citation page", /Page 7/],
    ["citation excerpt", /Citation excerpt/],
    ["normal answer", /A normal conversational answer\./],
    ["user text remains plain", /Keep \*\*user text\*\* plain\./],
    ["raw HTML is escaped", /&lt;img src=x onerror=alert\(1\)&gt;/],
  ]) {
    assert.match(html, pattern, `${label} was not rendered as expected`);
  }
  assert.doesNotMatch(
    html,
    /<img\b[^>]*onerror=|href="javascript:/i,
    "unsafe HTML or link protocol was rendered",
  );
  console.log("ChatPage Markdown, plain-text, safety, and citation checks passed.");
} finally {
  await server.close();
}
