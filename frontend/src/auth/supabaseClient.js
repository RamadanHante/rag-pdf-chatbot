const env = import.meta.env || {};
const url = typeof env.VITE_SUPABASE_URL === "string"
  ? env.VITE_SUPABASE_URL.trim()
  : "";
const anonKey = typeof env.VITE_SUPABASE_ANON_KEY === "string"
  ? env.VITE_SUPABASE_ANON_KEY.trim()
  : "";

let clientPromise = null;
let configurationError = "";
let validUrl = false;

if (url && anonKey) {
  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "https:" && parsedUrl.hostname !== "localhost") {
      throw new Error("The Supabase URL must use HTTPS.");
    }
    validUrl = true;
  } catch (error) {
    configurationError =
      error instanceof Error ? error.message : "Supabase configuration is invalid.";
  }
} else if (url || anonKey) {
  configurationError =
    "Set both VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to enable accounts.";
}

export const isSupabaseConfigured = validUrl && Boolean(anonKey);
export const supabaseConfigurationError = configurationError;
const storageKey = validUrl
  ? `sb-${new URL(url).hostname.split(".")[0]}-auth-token`
  : "";

export function clearSupabaseSessionKeys(storage, key) {
  storage.removeItem(key);
  storage.removeItem(`${key}-code-verifier`);
  storage.removeItem(`${key}-user`);
}

export function getSupabaseClient() {
  if (!isSupabaseConfigured) return Promise.resolve(null);
  if (!clientPromise) {
    clientPromise = import("@supabase/supabase-js")
      .then(({ createClient }) =>
        createClient(url, anonKey, {
          auth: {
            autoRefreshToken: true,
            detectSessionInUrl: true,
            persistSession: true,
            storageKey,
          },
        }),
      )
      .catch((error) => {
        clientPromise = null;
        throw new Error(
          error instanceof Error
            ? `Could not initialize Supabase: ${error.message}`
            : "Could not initialize Supabase.",
        );
      });
  }
  return clientPromise;
}

export function clearStoredSupabaseSession() {
  if (!storageKey || typeof window === "undefined") return;
  try {
    clearSupabaseSessionKeys(window.localStorage, storageKey);
  } catch {
    throw new Error("Could not clear the saved account session from this browser.");
  }
}
