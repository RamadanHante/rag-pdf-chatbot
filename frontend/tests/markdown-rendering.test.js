import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./createTestServer.js";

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

const server = await createTestServer();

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
    {
      role: "assistant",
      text: "Current answer [S1].",
      sources: [
        {
          type: "web",
          citation_id: "S1",
          title: "Current release notes",
          url: "https://docs.example.com/latest?version=1",
          hostname: "docs.example.com",
          snippet: "The current release is available.",
        },
        {
          type: "web",
          citation_id: "S2",
          title: "Unsafe source",
          url: "javascript:alert(1)",
          hostname: "unsafe.example.com",
          snippet: "This must not render.",
        },
      ],
    },
    {
      role: "assistant",
      text: "Wikipedia background [S2].",
      sources: [
        {
          type: "wikipedia",
          citation_id: "S2",
          title: "FastAPI",
          url: "https://en.wikipedia.org/wiki/FastAPI",
          hostname: "en.wikipedia.org",
          snippet: "FastAPI is a web framework.",
        },
      ],
    },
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
    ["web source title", /Current release notes/],
    [
      "safe external source link",
      /href="https:\/\/docs\.example\.com\/latest\?version=1" target="_blank" rel="noopener noreferrer"/,
    ],
    ["web source citation id", /<div class="source-page">S1<\/div>/],
    ["web source excerpt", /The current release is available\./],
    ["PDF and web sources distinguished", /Web sources/],
    ["Wikipedia source type is explicit", /Wikipedia sources/],
    ["Wikipedia source badge", /<span class="source-icon">WIKI<\/span>/],
    ["Wikipedia article link", /href="https:\/\/en\.wikipedia\.org\/wiki\/FastAPI"/],
    ["Wikipedia snippet", /FastAPI is a web framework\./],
    ["normal answer", /A normal conversational answer\./],
    ["user text remains plain", /Keep \*\*user text\*\* plain\./],
    ["raw HTML is escaped", /&lt;img src=x onerror=alert\(1\)&gt;/],
  ]) {
    assert.match(html, pattern, `${label} was not rendered as expected`);
  }
  assert.doesNotMatch(
    html,
    /<img\b[^>]*onerror=|href="javascript:|This must not render/i,
    "unsafe HTML or link protocol was rendered",
  );
  console.log("ChatPage Markdown, plain-text, safety, and citation checks passed.");
} finally {
  await server.close();
}
