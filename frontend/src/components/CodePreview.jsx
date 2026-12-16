import { useMemo, useState } from "react";
import {
  extractHtmlCssSource,
  MAX_PREVIEW_CODE_LENGTH,
} from "../coderHelpers.js";

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "connect-src 'none'",
  "font-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

const REMOVED_ELEMENTS = [
  "script",
  "link",
  "base",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "portal",
];
const RESOURCE_ATTRIBUTES = new Set([
  "src",
  "srcset",
  "href",
  "xlink:href",
  "poster",
  "background",
  "data",
  "action",
  "formaction",
  "manifest",
  "ping",
  "cite",
  "longdesc",
  "codebase",
  "archive",
  "profile",
  "usemap",
  "srcdoc",
]);
const NON_RENDERING_ELEMENTS = new Set([
  "link",
  "meta",
  "noscript",
  "style",
  "template",
  "title",
]);
const PREVIEW_SCROLL_STYLES = "<style>html,body{overflow:auto!important}</style>";
const PREVIEW_PAGE_RADIO_NAME =
  /^(?:page|pages|view|screen|navigation|nav|tab|route)(?:[-_].*)?$/i;

function stripCssResources(css) {
  return css
    .replace(/@import\b[^;]*(?:;|$)/gi, "")
    .replace(/url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi, "none");
}

function isSafeLocalResource(element, name, value) {
  const normalized = value.trim().toLowerCase();
  if (name === "href" || name === "xlink:href") {
    return normalized.startsWith("#");
  }
  if (name === "src" && element === "img") {
    return /^data:image\/(?:png|gif|jpe?g|webp|svg\+xml);/i.test(normalized);
  }
  return false;
}

function sanitizePreviewDocument(html, Parser = globalThis.DOMParser) {
  if (typeof Parser !== "function") {
    throw new Error("HTML preview is unavailable in this environment.");
  }

  const parsed = new Parser().parseFromString(html, "text/html");
  parsed.querySelectorAll(REMOVED_ELEMENTS.join(",")).forEach((element) => {
    element.remove();
  });
  parsed.querySelectorAll("meta[http-equiv]").forEach((element) => {
    const directive = element.getAttribute("http-equiv").toLowerCase();
    if (directive === "refresh" || directive === "content-security-policy") {
      element.remove();
    }
  });
  parsed.querySelectorAll("form").forEach((form) => {
    form.replaceWith(...form.childNodes);
  });
  parsed.querySelectorAll("*").forEach((element) => {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || RESOURCE_ATTRIBUTES.has(name)) {
        if (
          RESOURCE_ATTRIBUTES.has(name) &&
          isSafeLocalResource(element.localName, name, attribute.value)
        ) {
          continue;
        }
        element.removeAttribute(attribute.name);
      } else if (name === "style") {
        element.setAttribute(name, stripCssResources(attribute.value));
      }
    }
    if (element.localName === "style") {
      element.textContent = stripCssResources(element.textContent);
    }
  });

  const hasRenderableContent = [...parsed.body.childNodes].some((node) => {
    if (node.nodeType === 3) return Boolean(node.textContent.trim());
    if (node.nodeType !== 1) return false;
    return !NON_RENDERING_ELEMENTS.has(node.localName);
  });

  return {
    html: `<!doctype html>${parsed.documentElement.outerHTML}`,
    hasRenderableContent,
  };
}

function findPageRadioOptions(html, Parser = globalThis.DOMParser) {
  if (typeof Parser !== "function") return [];
  const parsed = new Parser().parseFromString(html, "text/html");
  const radios = [...parsed.querySelectorAll('input[type="radio"][name]')];
  const options = new Map();
  for (const radio of radios) {
    if (!radio.id || !PREVIEW_PAGE_RADIO_NAME.test(radio.name) || options.has(radio.id)) {
      continue;
    }
    const labels = [...parsed.querySelectorAll("label")]
      .filter((candidate) => candidate.getAttribute("for") === radio.id)
      .map((label) => label.textContent?.trim())
      .filter(Boolean)
      .sort((left, right) => left.length - right.length);
    const label = labels.find((text) => text.length <= 48) ||
      radio.id.replace(/^(?:nav|page|view|screen|route)[-_]?/i, "")
        .replace(/[-_]+/g, " ")
        .replace(/\b\w/g, (letter) => letter.toUpperCase());
    options.set(radio.id, { id: radio.id, label, checked: radio.checked });
  }
  return [...options.values()];
}

export function sanitizePreviewHtml(html, Parser = globalThis.DOMParser) {
  return sanitizePreviewDocument(html, Parser).html;
}

export function canPreviewCode(code, language) {
  return (
    typeof code === "string" &&
    code.length <= MAX_PREVIEW_CODE_LENGTH &&
    ["html", "css"].includes(language?.toLowerCase())
  );
}

export function createPreviewDocument(
  code,
  language,
  Parser = globalThis.DOMParser,
  activePageRadioId = null,
) {
  if (!canPreviewCode(code, language)) {
    throw new Error("This code cannot be previewed.");
  }

  if (language.toLowerCase() === "css") {
    const previewContent = `<style>${stripCssResources(code).replace(/</g, "\\3C ")}</style>`;
    return {
      document: `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}">
<meta name="viewport" content="width=device-width, initial-scale=1">
${PREVIEW_SCROLL_STYLES}
</head>
<body>${previewContent}</body>
</html>`,
      hasRenderableContent: true,
    };
  }

  const previewSource = extractHtmlCssSource(code);
  const preview = sanitizePreviewDocument(previewSource, Parser);
  if (activePageRadioId) {
    const parsed = new Parser().parseFromString(preview.html, "text/html");
    const selectedRadio = [...parsed.querySelectorAll('input[type="radio"][name]')].find(
      (radio) => radio.id === activePageRadioId &&
        PREVIEW_PAGE_RADIO_NAME.test(radio.name),
    );
    if (selectedRadio) {
      for (const radio of parsed.querySelectorAll('input[type="radio"][name]')) {
        if (radio.name === selectedRadio.name) radio.removeAttribute("checked");
      }
      selectedRadio.setAttribute("checked", "");
      preview.html = `<!doctype html>${parsed.documentElement.outerHTML}`;
    }
  }
  const viewportMeta = /<meta\b[^>]*\bname=["']viewport["']/i.test(preview.html)
    ? ""
    : '<meta name="viewport" content="width=device-width, initial-scale=1">';
  const document = preview.html.replace(
    /<head(?:\s[^>]*)?>/i,
    (head) =>
      `${head}<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}">${viewportMeta}${PREVIEW_SCROLL_STYLES}`,
  );
  return { document, hasRenderableContent: preview.hasRenderableContent };
}

export function buildPreviewDocument(code, language) {
  return createPreviewDocument(code, language).document;
}

export default function CodePreview({ code, language, onClose }) {
  const [selectedPageRadioId, setSelectedPageRadioId] = useState(null);
  const previewSource = canPreviewCode(code, language)
    ? extractHtmlCssSource(code)
    : "";
  const pageOptions = useMemo(
    () => findPageRadioOptions(previewSource),
    [previewSource],
  );
  const activePageRadioId = pageOptions.some(
    (option) => option.id === selectedPageRadioId,
  )
    ? selectedPageRadioId
    : pageOptions.find((option) => option.checked)?.id || null;
  const preview = useMemo(
    () => !canPreviewCode(code, language) || typeof DOMParser === "undefined"
      ? null
      : createPreviewDocument(code, language, globalThis.DOMParser, activePageRadioId),
    [code, language, activePageRadioId],
  );
  if (!canPreviewCode(code, language)) return null;

  return (
    <section className="code-preview" aria-label="HTML/CSS preview">
      <div className="code-preview-header">
        <h3>Preview</h3>
        <button className="btn small-btn" type="button" onClick={onClose}>
          Close preview
        </button>
      </div>
      {pageOptions.length > 1 && (
        <nav className="code-preview-pages" aria-label="Preview pages">
          {pageOptions.map((option) => (
            <button
              className="btn small-btn"
              type="button"
              key={option.id}
              aria-pressed={option.id === activePageRadioId}
              onClick={() => setSelectedPageRadioId(option.id)}
            >
              {option.label}
            </button>
          ))}
        </nav>
      )}
      {preview?.hasRenderableContent ? (
        <iframe
          title="Generated HTML and CSS preview"
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={preview.document}
        />
      ) : (
        <p className="code-preview-empty" role="status">
          There is no previewable HTML content in this code.
        </p>
      )}
    </section>
  );
}
