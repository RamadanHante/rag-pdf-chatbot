# Chat Markdown Formatting Report

## Root cause

The React chat view rendered every message as a plain string inside a `.text` element. CSS used `white-space: pre-wrap`, but this only preserved whitespace; it did not parse Markdown. Consequently valid Markdown syntax such as `**bold**`, `*italic*`, headings, lists, and fenced code appeared as literal markers. Escaped asterisks such as `\*` are Markdown's way to request a literal `*`; the renderer now follows that syntax rather than stripping asterisks or backslashes indiscriminately.

No Markdown renderer was present in the frontend dependencies. Citations were already rendered separately from assistant text by the `Sources` component in `ChatPage.jsx`.

## Files inspected

- [`frontend/src/pages/ChatPage.jsx`](./frontend/src/pages/ChatPage.jsx) — chat message and source rendering.
- [`frontend/src/styles.css`](./frontend/src/styles.css) — message bubbles, citations, theme tokens, and responsive styles.
- [`frontend/src/App.jsx`](./frontend/src/App.jsx) — mapping of persisted backend assistant messages into the chat view.
- [`frontend/src/api.js`](./frontend/src/api.js) — chat request and response handling.
- [`frontend/package.json`](./frontend/package.json) and [`frontend/package-lock.json`](./frontend/package-lock.json) — existing dependencies and lockfile.
- [`frontend/src/main.jsx`](./frontend/src/main.jsx) — React application entry point.

## Implementation

### Markdown rendering

- Added `react-markdown` to parse and render assistant messages as React elements.
- Added `remark-gfm` for tables, strikethrough, and GitHub-flavored Markdown.
- Added `remark-breaks` so ordinary line breaks in generated answers are displayed as line breaks.
- User and error messages remain plain text; only assistant message bodies use the Markdown renderer.
- No raw-HTML rendering plugin is enabled. Raw HTML in an answer is escaped as text, and unsafe URL schemes are neutralized by the Markdown renderer. The tests verify both behaviors.
- Escaped asterisks remain literal characters; valid bold/italic syntax is rendered. No global removal or rewrite of `*` characters was added.

### Presentation

Assistant answer styling now gives headings restrained sizes, spaces paragraphs and lists, indents nested lists, and formats blockquotes, inline/fenced code, links, tables, and horizontal rules. Assistant bubbles have a wider reading measure while retaining responsive mobile sizing.

The `Sources` component and its document attribution, page summary, and expandable page/snippet citations remain separate and unchanged. Saved assistant history is passed through the same message renderer, so existing saved answers receive Markdown formatting without changing stored history. No backend or API changes were made.

Streaming is not implemented in the existing frontend: `api.js` awaits a normal JSON response from `/api/chat`. There was no streaming behavior to preserve or test.

## Files changed

- [`frontend/src/pages/ChatPage.jsx`](./frontend/src/pages/ChatPage.jsx) — render assistant bodies as safe Markdown; leave user/error text and sources intact.
- [`frontend/src/styles.css`](./frontend/src/styles.css) — style structured answer elements and responsive assistant width.
- [`frontend/package.json`](./frontend/package.json) and [`frontend/package-lock.json`](./frontend/package-lock.json) — add Markdown runtime dependencies and a focused test command.
- [`frontend/tests/markdown-rendering.test.js`](./frontend/tests/markdown-rendering.test.js) — server-render the actual chat component and assert formatting, safety, normal text, and citations.
- [`CHAT_MARKDOWN_FORMATTING_REPORT.md`](./CHAT_MARKDOWN_FORMATTING_REPORT.md) — this report.

## Verification

- `npm run test:markdown` from `frontend/` — **passed**. It verifies headings, bold/italic/bold-italic, explicit line breaks, numbered and nested bullet lists, blockquotes, GFM tables, inline/fenced code, escaped asterisks, normal assistant text, unparsed user text, citation pages/snippets, escaped raw HTML, and neutralized `javascript:` links.
- `npm run build` from `frontend/` — **passed** (Vite production build).
- `npm audit --omit=dev` — **0 production dependency vulnerabilities**.
- Full `npm audit` reports one high and one moderate issue in the existing Vite/esbuild development/build toolchain. The committed baseline already used Vite `5.4.21` and esbuild `0.21.5`; they were not upgraded because changing build tooling is unrelated to this task.
- The production JavaScript bundle is 332.60 kB (104.09 kB gzip). This is an increase over the prior reported build and is the cost of Markdown parsing/GFM support; no production runtime performance benchmark was performed.

## Limitations

- LLM output quality and choice of Markdown structure remain model-dependent; the renderer formats valid Markdown but does not force answers into lists or sections.
- The user-visible literal `*` in escaped Markdown is intentional. Malformed or non-Markdown formatting from a model may still appear as text.
- No live Gemini/Claude request, production PDF retrieval, deployment, or streaming test was performed. Existing source citation rendering was exercised with a representative saved-message shape in the component test.
- Dependency audit findings are limited to development/build tools as described above; they were not addressed here.

No backend behavior, PDF processing, embeddings, retrieval, ChromaDB data, production data, deployment, or GitHub state was changed.
