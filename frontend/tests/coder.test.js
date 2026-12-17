import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./createTestServer.js";
import {
  copyCodeToClipboard,
  extractHtmlCssSource,
  MAX_PREVIEW_CODE_LENGTH,
  normalizeCodeLanguage,
} from "../src/coderHelpers.js";
import { createProjectRecord } from "../src/services/codeProjectStorage.js";

const server = await createTestServer();
const originalFetch = globalThis.fetch;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalDOMParser = Object.getOwnPropertyDescriptor(globalThis, "DOMParser");

try {
  const api = await server.ssrLoadModule("/src/api.js");
  const { default: CoderPage } = await server.ssrLoadModule("/src/pages/CoderPage.jsx");
  const previewModule = await server.ssrLoadModule("/src/components/CodePreview.jsx");
  const {
    default: CodePreview,
    buildPreviewDocument,
    canPreviewCode,
    createPreviewDocument,
    sanitizePreviewHtml,
  } = previewModule;
  const { default: Sidebar } = await server.ssrLoadModule("/src/components/Sidebar.jsx");
  const { default: ChatPage } = await server.ssrLoadModule("/src/pages/ChatPage.jsx");

  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true,
      json: async () => ({ code: "<h1>Hello</h1>", language: "HTML" }),
    };
  };
  const payload = {
    instructions: "Create a greeting page",
    language: "HTML",
  };
  assert.deepEqual(await api.generateCode(payload), {
    code: "<h1>Hello</h1>",
    language: "HTML",
  });
  assert.equal(requests[0].url, "/api/guest/session");
  assert.equal(requests[1].url, "/api/code");
  assert.deepEqual(JSON.parse(requests[1].options.body), payload);
  const improvementPayload = {
    instructions: "Add a footer",
    language: "HTML",
    current_code: "<main>Existing source</main>",
  };
  await api.improveCode(improvementPayload);
  assert.equal(requests[2].url, "/api/code/improve");
  assert.deepEqual(JSON.parse(requests[2].options.body), improvementPayload);

  const generatedProjectCases = [
    {
      prompt: "Create a YouTube-like page with HTML and CSS only. Do not add any other code or scripts.",
      language: "HTML",
      code: "<!doctype html><html><head><style>body{margin:0}main{display:grid}</style></head><body><header>YouTube</header><main><h1>Video feed</h1></main></body></html>",
      visible: "Video feed",
    },
    {
      prompt: "Create a two-page web UI using HTML and CSS only.",
      language: "HTML",
      code: '<input type="radio" name="page" id="home" checked><input type="radio" name="page" id="about"><nav><label for="home">Home</label><label for="about">About</label></nav><main><section class="home">Home page</section><section class="about">About page</section></main><style>.about{display:none}#about:checked~main .home{display:none}#about:checked~main .about{display:block}</style>',
      visible: "About page",
    },
    {
      prompt: "Complete document",
      language: "HTML",
      code: "<html><head><title>Page</title></head><body><main>Complete page</main></body></html>",
      visible: "Complete page",
    },
    {
      prompt: "HTML fragment",
      language: "HTML",
      code: "<article><h1>Fragment</h1></article>",
      visible: "Fragment",
    },
    {
      prompt: "Embedded CSS",
      language: "HTML",
      code: "<main>Embedded CSS</main><style>main{color:navy}</style>",
      visible: "Embedded CSS",
    },
    {
      prompt: "Separate CSS",
      language: "HTML",
      code: "<main>Separate CSS</main>\n\nCSS:\nmain { color: coral; }",
      visible: "Separate CSS",
    },
    {
      prompt: "Markdown fenced HTML",
      language: "HTML",
      code: "Here is the page:\n```html\n<main>Fenced page</main>\n```",
      visible: "Fenced page",
    },
    {
      prompt: "HTML mixed with explanation",
      language: "HTML",
      code: "The complete page follows:\n<main>Explained page</main>\nThis is the end of the example.",
      visible: "Explained page",
    },
    {
      prompt: "HTML with JavaScript",
      language: "HTML",
      code: "<main>Static page</main><script>window.pwned=true</script>",
      visible: "Static page",
    },
    {
      prompt: "Python only",
      language: "Python",
      code: "print('not HTML')",
      visible: null,
    },
  ];
  for (const generatedCase of generatedProjectCases) {
    globalThis.fetch = async (url, options) => {
      assert.equal(url, "/api/code");
      assert.deepEqual(JSON.parse(options.body), {
        instructions: generatedCase.prompt,
        language: generatedCase.language,
      });
      return {
        ok: true,
        json: async () => ({
          code: generatedCase.code,
          language: generatedCase.language,
        }),
      };
    };
    const response = await api.generateCode({
      instructions: generatedCase.prompt,
      language: generatedCase.language,
    });
    const project = createProjectRecord({
      name: generatedCase.prompt,
      language: response.language,
      code: response.code,
    });
    assert.equal(project.code, generatedCase.code);
    if (generatedCase.visible === null) {
      assert.equal(extractHtmlCssSource(project.code), "");
      assert.equal(canPreviewCode(project.code, project.language), false);
      continue;
    }

    let parsedSource = "";
    globalThis.DOMParser = class GeneratedProjectParser {
      parseFromString(html) {
        parsedSource = html;
        const hasBodyContent = /<(?:main|article|section|div|nav|header)\b/i.test(html);
        return {
          body: {
            childNodes: hasBodyContent
              ? [{ nodeType: 1, localName: "main" }]
              : [],
          },
          documentElement: {
            outerHTML: `<html><head></head><body>${html}</body></html>`,
          },
          querySelectorAll: () => [],
        };
      }
    };
    const generatedPreview = renderToStaticMarkup(
      React.createElement(CodePreview, {
        code: project.code,
        language: project.language,
        onClose() {},
      }),
    );
    assert.match(generatedPreview, /<iframe[^>]*sandbox=""[^>]*>/);
    assert.ok(parsedSource.includes(generatedCase.visible));
    assert.match(parsedSource, /<main|<article|<section|<div|<nav|<header/i);
  }
  if (originalDOMParser) {
    Object.defineProperty(globalThis, "DOMParser", originalDOMParser);
  } else {
    delete globalThis.DOMParser;
  }

  const coderHtml = renderToStaticMarkup(React.createElement(CoderPage));
  assert.match(coderHtml, /<h1>Coder<\/h1>/);
  assert.match(coderHtml, /Generate a new project/);
  assert.match(coderHtml, /Programming language/);
  assert.match(coderHtml, /Generate project/);
  assert.match(coderHtml, /New project/);
  assert.match(coderHtml, /aria-expanded="true"[^>]*aria-controls="coder-generate-panel"/);
  assert.match(coderHtml, /aria-expanded="true"[^>]*aria-controls="coder-project-panel"/);
  assert.doesNotMatch(coderHtml, /<iframe|Copy code/);

  const sidebarHtml = renderToStaticMarkup(
    React.createElement(Sidebar, {
      page: "coder",
      onNavigate() {},
      health: true,
      open: false,
      documents: [{ id: "doc-1", name: "Guide.pdf", status: "ready" }],
      activeDoc: { id: "doc-1" },
    }),
  );
  assert.match(sidebarHtml, /Coder/);
  assert.match(sidebarHtml, /nav-item active/);
  assert.match(sidebarHtml, /Guide\.pdf/);
  assert.ok(sidebarHtml.indexOf("Guide.pdf") < sidebarHtml.indexOf("Settings"));
  assert.ok(sidebarHtml.indexOf("Settings") < sidebarHtml.indexOf("About"));
  assert.doesNotMatch(sidebarHtml, /theme-control|Light<\/button>|Dark<\/button>/);

  assert.equal(canPreviewCode("<h1>Hi</h1>", "HTML"), true);
  assert.equal(canPreviewCode("body { color: red }", "CSS"), true);
  assert.equal(canPreviewCode("alert(1)", "JavaScript"), false);
  assert.equal(canPreviewCode("x".repeat(MAX_PREVIEW_CODE_LENGTH + 1), "HTML"), false);
  assert.equal(normalizeCodeLanguage("js"), "JavaScript");
  assert.equal(normalizeCodeLanguage("cpp"), "C++");
  const previewCases = [
    ["simple HTML with CSS", "<main><h1>Simple</h1><style>h1 { color: red; }</style></main>", /<h1>Simple<\/h1>/],
    ["complete document", "<!doctype html><html><head><style>body { color: red; }</style></head><body><main>Document</main></body></html>", /<main>Document<\/main>/],
    ["HTML with JavaScript", "<main>Static output</main><script>window.pwned = true;</script>", /<main>Static output<\/main>/],
    ["HTML with CSS and JavaScript", "<html><head><style>main { color: blue; }</style></head><body><main>Mixed</main><script>alert(1)</script></body></html>", /<main>Mixed<\/main>/],
    ["HTML and Python", "<section>Python example is not part of this preview</section>\n```python\nprint('not HTML')\n```\n", /<section>Python example is not part of this preview<\/section>/],
    ["Markdown HTML and CSS fences", "Example:\n```html\n<main>Fenced page</main>\n```\n```css\nmain { color: green; }\n```\n```javascript\nalert(1)\n```", /<main>Fenced page<\/main>/],
    ["HTML fragment", "<article><h2>Fragment</h2><p>No document wrapper</p></article>", /<p>No document wrapper<\/p>/],
    ["responsive landing page", "<!doctype html><html><head><style>@media (max-width: 700px) { .hero { display: block; } }</style></head><body><header>Brand</header><main class=\"hero\"><h1>Landing</h1></main></body></html>", /<main class="hero">/],
  ];
  for (const [label, source, expectedMarkup] of previewCases) {
    const extracted = extractHtmlCssSource(source);
    assert.match(extracted, expectedMarkup, `${label} should retain its HTML`);
    assert.equal(canPreviewCode(source, "HTML"), true, `${label} should open the preview`);
  }
  const fencedHtmlCss = extractHtmlCssSource(previewCases[5][1]);
  assert.match(fencedHtmlCss, /<style>main \{ color: green; \}<\/style>/);
  assert.doesNotMatch(fencedHtmlCss, /alert\(1\)|print\(/);
  const labeledHtmlCss = extractHtmlCssSource(
    "<main>Plain sections</main>\n\nCSS:\nmain { color: coral; }\n\nPython:\nprint('not preview content')",
  );
  assert.match(labeledHtmlCss, /<style>main \{ color: coral; \}<\/style>/);
  assert.doesNotMatch(labeledHtmlCss, /print\(/);
  assert.match(extractHtmlCssSource("<body><main>Body fragment</main></body>"), /<main>Body fragment<\/main>/);
  assert.equal(extractHtmlCssSource("```python\nprint('hello')\n```\n{\"title\":\"JSON\"}"), "");
  assert.equal(extractHtmlCssSource("```\nconst example = '<div>not HTML</div>';\n```"), "");
  assert.equal(extractHtmlCssSource("There is no markup in this response."), "");
  const twoPageSource =
    '<!doctype html><html><head><style>#page2:checked~main .home{display:none}' +
    '#page2:checked~main .about{display:block}.about{display:none}</style></head>' +
    '<body><input type="radio" name="navigation" id="page1" checked>' +
    '<input type="radio" name="navigation" id="page2">' +
    '<nav><label for="page1">Home</label><label for="page2">About</label></nav>' +
    '<main><section class="home">Home page</section>' +
    '<section class="about">About page</section></main></body></html>';
  class PageRadioParser {
    parseFromString(source) {
      const radios = [...source.matchAll(/<input\b[^>]*type=["']radio["'][^>]*>/gi)].map(
        ([tag]) => {
          const attributes = Object.fromEntries(
            [...tag.matchAll(/([^\s=]+)=["']([^"']*)["']/g)].map((match) => [
              match[1],
              match[2],
            ]),
          );
          if (/\schecked(?:\s|>)/i.test(tag)) attributes.checked = "";
          return {
            localName: "input",
            nodeType: 1,
            get id() { return attributes.id || ""; },
            get name() { return attributes.name || ""; },
            get checked() { return Object.prototype.hasOwnProperty.call(attributes, "checked"); },
            get attributes() {
              return Object.entries(attributes).map(([name, value]) => ({ name, value }));
            },
            removeAttribute(name) { delete attributes[name]; },
            setAttribute(name, value) { attributes[name] = value; },
            toString() {
              return `<input ${Object.entries(attributes)
                .map(([name, value]) => `${name}="${value}"`).join(" ")}>`;
            },
          };
        },
      );
      const labels = [...source.matchAll(/<label\b[^>]*for=["']([^"']+)["'][^>]*>([\s\S]*?)<\/label>/gi)]
        .map(([, id, textContent]) => ({
          getAttribute: (name) => name === "for" ? id : null,
          textContent: textContent.replace(/<[^>]*>/g, ""),
        }));
      const elements = [...radios];
      return {
        body: { childNodes: [{ nodeType: 1, localName: "main" }] },
        documentElement: {
          get outerHTML() {
            let radioIndex = 0;
            const output = source.replace(
              /<input\b[^>]*type=["']radio["'][^>]*>/gi,
              () => radios[radioIndex++].toString(),
            );
            return `<html><head></head><body>${output}</body></html>`;
          },
        },
        querySelectorAll(selector) {
          if (selector === "*") return elements;
          if (selector === 'input[type="radio"][name]') return radios.filter((radio) => radio.name);
          if (selector === "label") return labels;
          return [];
        },
      };
    }
  }
  globalThis.DOMParser = PageRadioParser;
  const twoPagePreviewHtml = renderToStaticMarkup(
    React.createElement(CodePreview, {
      code: twoPageSource,
      language: "HTML",
      onClose() {},
    }),
  );
  assert.match(twoPagePreviewHtml, /aria-label="Preview pages"/);
  assert.match(twoPagePreviewHtml, /aria-pressed="true">Home<\/button>/);
  assert.match(twoPagePreviewHtml, /aria-pressed="false">About<\/button>/);
  const aboutPageDocument = createPreviewDocument(
    twoPageSource,
    "HTML",
    PageRadioParser,
    "page2",
  ).document;
  assert.match(aboutPageDocument, /id="page2" checked=""/);
  assert.doesNotMatch(aboutPageDocument, /id="page1" checked=""/);
  assert.match(aboutPageDocument, /script-src &#39;none&#39;|script-src 'none'/);
  if (originalDOMParser) {
    Object.defineProperty(globalThis, "DOMParser", originalDOMParser);
  } else {
    delete globalThis.DOMParser;
  }
  const previewDocument = buildPreviewDocument("body { color: red }", "CSS");
  assert.match(previewDocument, /<style>html,body\{overflow:auto!important\}<\/style>/);
  const cssOnlyPreview = buildPreviewDocument(
    "@import url(https://cdn.invalid/theme.css); body { color: red; background: url(https://cdn.invalid/bg.png) }",
    "CSS",
  );
  assert.match(previewDocument, /default-src &#39;none&#39;|default-src 'none'/);
  assert.match(previewDocument, /script-src &#39;none&#39;|script-src 'none'/);
  assert.match(previewDocument, /connect-src &#39;none&#39;|connect-src 'none'/);
  assert.match(previewDocument, /frame-src &#39;none&#39;|frame-src 'none'/);
  assert.match(previewDocument, /form-action &#39;none&#39;|form-action 'none'/);
  assert.doesNotMatch(cssOnlyPreview, /@import|cdn\.invalid/);
  assert.match(cssOnlyPreview, /body \{ color: red; background: none \}/);
  assert.match(buildPreviewDocument("</style><script>bad()</script>", "CSS"), /\\3C \/style>/);

  delete globalThis.DOMParser;
  const emptyPreviewHtml = renderToStaticMarkup(
    React.createElement(CodePreview, { code: "", language: "HTML", onClose() {} }),
  );
  assert.match(emptyPreviewHtml, /no previewable HTML content/i);
  assert.doesNotMatch(emptyPreviewHtml, /<iframe/);

  globalThis.DOMParser = class {
    parseFromString() {
      return {
        body: { childNodes: [{ nodeType: 1, localName: "main" }] },
        documentElement: {
          outerHTML: "<html><head></head><body><main>Preview</main></body></html>",
        },
        querySelectorAll: () => [],
      };
    }
  };
  const previewHtml = renderToStaticMarkup(
    React.createElement(CodePreview, {
      code: "<main>Preview</main>",
      language: "HTML",
      onClose() {},
    }),
  );
  if (originalDOMParser) {
    Object.defineProperty(globalThis, "DOMParser", originalDOMParser);
  } else {
    delete globalThis.DOMParser;
  }
  assert.match(previewHtml, /<iframe[^>]*sandbox=""[^>]*>/);
  assert.match(previewHtml, /referrerPolicy="no-referrer"/);
  assert.match(previewHtml, /Close preview/);
  assert.doesNotMatch(previewHtml, /Scripts and external resources are removed/);
  assert.doesNotMatch(previewHtml, /allow-same-origin|allow-scripts/);
  assert.match(previewHtml, /&lt;main&gt;Preview&lt;\/main&gt;/);

  const previousClipboardNavigator = {
    clipboard: {
      copied: "",
      async writeText(value) {
        this.copied = value;
      },
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: previousClipboardNavigator,
  });
  await copyCodeToClipboard("copied source");
  assert.equal(previousClipboardNavigator.clipboard.copied, "copied source");

  const chatHtml = renderToStaticMarkup(
    React.createElement(ChatPage, {
      documents: [],
      activeDoc: null,
      uploads: [],
      messages: [{ role: "assistant", text: "```html\n<script>no()</script>\n```" }],
      sending: false,
      historyLoading: false,
      clearing: false,
      onAsk() {},
      onClear() {},
      onGoDocuments() {},
    }),
  );
  assert.match(chatHtml, /<pre><code/);
  assert.doesNotMatch(chatHtml, /<iframe|<script>no\(\)<\/script>/);

  const defaultAppHtml = renderToStaticMarkup(React.createElement((await server.ssrLoadModule("/src/App.jsx")).default));
  assert.match(defaultAppHtml, /aria-label="Toggle navigation sidebar"/);
  assert.match(defaultAppHtml, /aria-label="Switch to light mode"/);
  assert.doesNotMatch(defaultAppHtml, /theme-control/);
  assert.match(defaultAppHtml, /class="app"/);
  assert.ok(
    defaultAppHtml.indexOf('class="topbar-title"') <
      defaultAppHtml.indexOf('class="icon-btn theme-toggle"'),
  );

  const stylesPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../src/styles.css",
  );
  const styles = readFileSync(stylesPath, "utf8");
  const coderPageSource = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/pages/CoderPage.jsx"),
    "utf8",
  );
  assert.match(coderPageSource, /aria-label="Editable source code"/);
  assert.match(coderPageSource, /Ask AI to improve this project/);
  assert.match(coderPageSource, /Version history/);
  assert.match(styles, /\.topbar\s*\{[^}]*height:\s*48px/);
  assert.match(styles, /\.topbar-title\s*\{[^}]*flex:\s*1 1 auto/);
  assert.match(styles, /\.topbar \.icon-btn\s*\{[^}]*flex-shrink:\s*0/);
  assert.match(styles, /\.app\.sidebar-collapsed \.sidebar/);
  assert.match(styles, /\.app\.sidebar-collapsed \.sidebar\s*\{[^}]*visibility:\s*hidden/);
  assert.match(styles, /\.sidebar\s*\{[^}]*transition:\s*width \.2s ease/);
  assert.match(styles, /\.coder-workspace\.with-preview\s*\{\s*grid-template-columns:\s*minmax\(0,\s*\.9fr\)\s+minmax\(0,\s*1\.25fr\)/);
  assert.match(styles, /@media \(max-width: 760px\)[\s\S]*?\.coder-workspace\.with-preview\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(styles, /\.coder-editor\s*\{[^}]*overflow:\s*auto/);
  assert.match(styles, /\.code-preview iframe\s*\{[^}]*height:\s*min\(72vh,\s*680px\)/);
  assert.match(styles, /@media \(max-width: 760px\)[\s\S]*?\.code-preview iframe\s*\{[^}]*height:\s*min\(58vh,\s*520px\)/);

  class FixtureElement {
    constructor(localName, attributes = {}, textContent = "", childNodes = []) {
      this.localName = localName;
      this.nodeType = 1;
      this._attributes = { ...attributes };
      this.textContent = textContent;
      this.childNodes = childNodes;
      this.removed = false;
    }

    get attributes() {
      return Object.entries(this._attributes).map(([name, value]) => ({ name, value }));
    }

    getAttribute(name) {
      return this._attributes[name] ?? null;
    }

    removeAttribute(name) {
      delete this._attributes[name];
    }

    setAttribute(name, value) {
      this._attributes[name] = value;
    }

    remove() {
      this.removed = true;
    }

    replaceWith(...nodes) {
      this.removed = true;
      for (const node of nodes) node.removed = false;
    }
  }
  const fixtureElements = [
    new FixtureElement("script"),
    new FixtureElement("link", { rel: "stylesheet", href: "https://cdn.invalid/site.css" }),
    new FixtureElement("iframe", { src: "https://evil.invalid" }),
    new FixtureElement("form", { action: "https://evil.invalid" }, "", [
      new FixtureElement("input", { name: "kept" }),
    ]),
    new FixtureElement("meta", { "http-equiv": "refresh", content: "0;url=https://evil.invalid" }),
    new FixtureElement("meta", { "http-equiv": "content-security-policy", content: "script-src *" }),
    new FixtureElement("div", {
      onclick: "alert(1)",
      style: "color: red; background-image: url(https://evil.invalid/a.png)",
      id: "content",
    }),
    new FixtureElement("img", { src: "https://evil.invalid/image.png" }),
    new FixtureElement("img", { src: "data:image/png;base64,AAAA" }),
    new FixtureElement("main", {}, "Visible page"),
    new FixtureElement("style", {}, '@import url("https://evil.invalid/x.css"); body { color: red; background: url(https://evil.invalid/a.png); }'),
  ];
  class FixtureDOMParser {
    parseFromString() {
      const documentElement = {
        get outerHTML() {
          const serialize = (element) => {
            if (element.removed) return "";
            const attributes = Object.entries(element._attributes)
              .map(([name, value]) => ` ${name}="${value}"`)
              .join("");
            return `<${element.localName}${attributes}>${element.textContent}${
              element.childNodes.map(serialize).join("")
            }</${element.localName}>`;
          };
          return `<html><head>${fixtureElements
            .filter((element) => ["meta", "style"].includes(element.localName))
            .map(serialize).join("")}</head><body>${fixtureElements
            .filter((element) => !["meta", "style"].includes(element.localName))
            .map(serialize).join("")}</body></html>`;
        },
      };
      return {
        documentElement,
        body: {
          childNodes: fixtureElements.filter((element) =>
            !element.removed &&
            !["meta", "style"].includes(element.localName),
          ),
        },
        querySelectorAll(selector) {
          if (selector === "*") return fixtureElements.filter((element) => !element.removed);
          if (selector === "form") return fixtureElements.filter((element) => element.localName === "form" && !element.removed);
          if (selector === "meta[http-equiv]") return fixtureElements.filter((element) => element.localName === "meta" && !element.removed);
          return selector.split(",").flatMap((name) =>
            fixtureElements.filter((element) => element.localName === name && !element.removed),
          );
        },
      };
    }
  }
  const sanitizedHtml = sanitizePreviewHtml(
    "<!doctype html><html></html>",
    FixtureDOMParser,
  );
  const generatedHtmlPreview = createPreviewDocument(
    '<link rel="stylesheet" href="https://cdn.invalid/site.css"><script src="https://cdn.invalid/app.js"></script><main>Readable preview</main>',
    "HTML",
    FixtureDOMParser,
  );
  assert.equal(generatedHtmlPreview.hasRenderableContent, true);
  assert.doesNotMatch(generatedHtmlPreview.document, /<script|<link|cdn\.invalid/);
  assert.match(generatedHtmlPreview.document, /<main>Visible page<\/main>/);
  assert.match(generatedHtmlPreview.document, /style-src &#39;unsafe-inline&#39;|style-src 'unsafe-inline'/);
  assert.match(generatedHtmlPreview.document, /name="viewport" content="width=device-width, initial-scale=1"/);

  class EmptyDOMParser {
    parseFromString() {
      return {
        body: { childNodes: [] },
        documentElement: { outerHTML: "<html><head></head><body></body></html>" },
        querySelectorAll: () => [],
      };
    }
  }
  assert.equal(
    createPreviewDocument("", "HTML", EmptyDOMParser).hasRenderableContent,
    false,
  );
  assert.doesNotMatch(sanitizedHtml, /<script|<link|<iframe|<form|onclick|https:\/\/evil\.invalid/);
  assert.match(sanitizedHtml, /<div[^>]*style="color: red; background-image: none"[^>]*>/);
  assert.match(sanitizedHtml, /<img src="data:image\/png;base64,AAAA">/);
  assert.match(sanitizedHtml, /body \{ color: red; background: none; \}/);
  assert.doesNotMatch(sanitizedHtml, /@import|content-security-policy|http-equiv="refresh"/);

  console.log("Coder API, page, copy helper, preview isolation, and chat-safety checks passed.");
} finally {
  globalThis.fetch = originalFetch;
  if (originalNavigator) {
    Object.defineProperty(globalThis, "navigator", originalNavigator);
  } else {
    delete globalThis.navigator;
  }
  if (originalDOMParser) {
    Object.defineProperty(globalThis, "DOMParser", originalDOMParser);
  } else {
    delete globalThis.DOMParser;
  }
  await server.close();
}
