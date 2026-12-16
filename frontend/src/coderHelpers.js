export const MAX_PREVIEW_CODE_LENGTH = 50000;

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

export async function copyCodeToClipboard(code) {
  if (!globalThis.navigator?.clipboard?.writeText) {
    throw new Error("Clipboard access is unavailable in this browser.");
  }
  await globalThis.navigator.clipboard.writeText(code);
}
