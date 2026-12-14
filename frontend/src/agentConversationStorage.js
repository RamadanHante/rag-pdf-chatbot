const STORAGE_KEY = "agentConversations";
const VALID_ROLES = new Set(["user", "assistant", "error", "notice"]);
const INVALID_SCOPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function readAgentConversations() {
  try {
    const stored = globalThis.localStorage.getItem(STORAGE_KEY);
    if (stored === null) return {};

    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    return Object.fromEntries(
      Object.entries(parsed)
        .filter(
          ([scope]) =>
            scope.length > 0 && !INVALID_SCOPE_KEYS.has(scope)
        )
        .map(([scope, messages]) => [
          scope,
          Array.isArray(messages)
            ? messages
                .filter(
                  (message) =>
                    message &&
                    typeof message === "object" &&
                    ((VALID_ROLES.has(message.role) &&
                      typeof message.text === "string") ||
                      (message.role === "quiz" &&
                        typeof message.quizId === "string" &&
                        message.quizId.length > 0 &&
                        message.quizId.length <= 100))
                )
                .map((message) =>
                  message.role === "quiz"
                    ? { role: "quiz", quizId: message.quizId }
                    : {
                        role: message.role,
                        text: message.text,
                        ...(Array.isArray(message.sources)
                          ? { sources: message.sources }
                          : {}),
                        ...(typeof message.retry === "string"
                          ? { retry: message.retry }
                          : {}),
                        ...(typeof message.requestId === "string"
                          ? { requestId: message.requestId }
                          : {}),
                      }
                )
            : [],
        ])
    );
  } catch {
    return {};
  }
}

export function writeAgentConversations(conversations) {
  try {
    globalThis.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(conversations)
    );
  } catch {
    /* ignore unavailable storage */
  }
}
