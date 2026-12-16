export const MAX_PREVIEW_CODE_LENGTH = 50000;

const HTML_TAGS = new Set(`
  a abbr acronym address applet area article aside audio b base basefont bdi bdo
  big blockquote body br button canvas caption center cite code col colgroup data
  datalist dd del details dfn dialog dir div dl dt em embed fieldset figcaption
  figure font footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr
  html i iframe img input ins kbd keygen label legend li link main map mark marquee
  menu menuitem meta meter nav nobr noembed noframes noscript object ol optgroup
  option output p param picture plaintext portal pre progress q rb rp rt rtc ruby
  s samp script search section select slot small source span strike strong style sub
  summary sup table tbody td template textarea tfoot th thead time title tr track
  tt u ul var video wbr xmp svg math
`.trim().split(/\s+/));

const LANGUAGE_ALIASES = {
  "c#": "C#",
  csharp: "C#",
  cpp: "C++",
  golang: "Go",
  js: "JavaScript",
  py: "Python",
  rb: "Ruby",
  rs: "Rust",
  shell: "Shell",
  ts: "TypeScript",
};

export function normalizeCodeLanguage(language) {
  const trimmed = typeof language === "string" ? language.trim() : "";
  return LANGUAGE_ALIASES[trimmed.toLowerCase()] || trimmed;
}

function startsWithHtml(source) {
  let content = source.trim();
  while (content.startsWith("<!--")) {
    const commentEnd = content.indexOf("-->");
    if (commentEnd < 0) return false;
    content = content.slice(commentEnd + 3).trimStart();
  }
  if (/^<!doctype\s+html\b/i.test(content)) return true;
  const firstTag = /^<([a-z][a-z0-9-]*)\b/i.exec(content);
  return Boolean(
    firstTag &&
      (HTML_TAGS.has(firstTag[1].toLowerCase()) || firstTag[1].includes("-")),
  );
}

function extractRawHtml(source) {
  const documentStart = source.search(/<!doctype\s+html\b|<html\b/i);
  if (documentStart >= 0) {
    const documentEnd = source.toLowerCase().indexOf("</html>", documentStart);
    return source.slice(
      documentStart,
      documentEnd < 0 ? source.length : documentEnd + "</html>".length,
    );
  }

  const tagPattern = /<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi;
  let firstTag = -1;
  let lastTagEnd = -1;
  let match;
  while ((match = tagPattern.exec(source))) {
    if (HTML_TAGS.has(match[1].toLowerCase()) || match[1].includes("-")) {
      if (firstTag < 0) firstTag = match.index;
      lastTagEnd = tagPattern.lastIndex;
    }
  }
  return firstTag < 0 ? "" : source.slice(firstTag, lastTagEnd);
}

function extractLabeledCss(source) {
  const sections = [];
  const sectionPattern =
    /(?:^|\n)\s*(?:#{1,6}\s*)?(?:css|styles?)\s*:?[ \t]*\r?\n([\s\S]*?)(?=\n\s*(?:#{1,6}\s+|\b(?:html|javascript|js|typescript|python|java|json|sql|php|ruby|swift|kotlin|bash|go|rust|c\+\+|c#|c|other)\s*:?[ \t]*\r?\n)|$)/gi;
  let match;
  while ((match = sectionPattern.exec(source))) {
    const section = match[1].trim();
    if (/[^{]+\{[^}]*:[^}]*\}/s.test(section)) {
      sections.push(section);
    }
  }
  return sections;
}

export function extractHtmlCssSource(source) {
  if (typeof source !== "string") return "";
  const htmlBlocks = [];
  const cssBlocks = [];
  const unfencedSource = source.replace(
    /```([^\r\n`]*)\r?\n([\s\S]*?)```/g,
    (_fence, info, content) => {
      const language = info.trim().toLowerCase().split(/\s+/, 1)[0];
      if (["html", "htm", "xhtml"].includes(language)) {
        htmlBlocks.push(content.trim());
      } else if (language === "css") {
        cssBlocks.push(content.trim());
      } else if (!language && startsWithHtml(content)) {
        htmlBlocks.push(extractRawHtml(content));
      }
      return "\n";
    },
  );
  cssBlocks.push(...extractLabeledCss(unfencedSource));
  const rawHtml = extractRawHtml(unfencedSource);
  if (rawHtml) htmlBlocks.push(rawHtml);

  const html = htmlBlocks.filter(Boolean).join("\n");
  if (!html) return "";
  const css = cssBlocks.filter(Boolean).join("\n");
  if (!css) return html;

  const style = `<style>${css}</style>`;
  if (/<\/head\s*>/i.test(html)) {
    return html.replace(/<\/head\s*>/i, `${style}</head>`);
  }
  if (/<\/html\s*>/i.test(html)) {
    return html.replace(/<\/html\s*>/i, `${style}</html>`);
  }
  return `${html}\n${style}`;
}

export async function copyCodeToClipboard(code) {
  if (!globalThis.navigator?.clipboard?.writeText) {
    throw new Error("Clipboard access is unavailable in this browser.");
  }
  await globalThis.navigator.clipboard.writeText(code);
}
