import { getSupabaseClient, isSupabaseConfigured } from "./auth/supabaseClient.js";
import { isExplicitGuestMode } from "./auth/selectedMode.js";

const API_BASE = `${(import.meta.env.VITE_API_URL || "").replace(/\/$/, "")}/api`;
const recoveryListeners = new Set();
let recoveryRequired = false;

export function createGuestSessionGuard({
  supabaseConfigured = isSupabaseConfigured,
  supabaseClientProvider = getSupabaseClient,
  fetchImpl = (...args) => globalThis.fetch(...args),
  apiBase = API_BASE,
} = {}) {
  let guestSessionReady = false;
  let guestSessionPromise = null;

  return async function ensureGuestSession() {
    if (supabaseConfigured && !isExplicitGuestMode()) {
      try {
        const client = await supabaseClientProvider();
        const { data, error } = await client.auth.getSession();
        if (error) throw error;
        if (data?.session) {
          throw new Error(
            "Account data is not available yet. Sign out to continue with guest data.",
          );
        }
      } catch (error) {
        if (
          error instanceof Error &&
          error.message ===
            "Account data is not available yet. Sign out to continue with guest data."
        ) {
          throw error;
        }
        throw new Error(
          "Could not verify your account session. Guest data requests are blocked; try again.",
        );
      }
    }

    if (guestSessionReady) return;
    if (!guestSessionPromise) {
      guestSessionPromise = (async () => {
        let response;
        try {
          response = await fetchImpl(`${apiBase}/guest/session`, {
            method: "POST",
            credentials: "include",
          });
        } catch {
          throw new Error("Can't reach the server. Is the backend running?");
        }
        if (!response.ok) {
          let message = `Could not start a guest session (error ${response.status}).`;
          try {
            const data = await response.json();
            if (typeof data.detail === "string") message = data.detail;
          } catch {
            // Keep the default message.
          }
          if (/guest session.*(?:required|unavailable|expired)/i.test(message)) {
            setRecoveryRequired(true);
          }
          throw new Error(message);
        }
        guestSessionReady = true;
      })();
    }

    try {
      await guestSessionPromise;
    } finally {
      guestSessionPromise = null;
    }
  };
}

export const ensureGuestSession = createGuestSessionGuard();

function setRecoveryRequired(required) {
  recoveryRequired = required;
  recoveryListeners.forEach((listener) => listener(recoveryRequired));
}

export function subscribeGuestSessionRecovery(listener) {
  recoveryListeners.add(listener);
  listener(recoveryRequired);
  return () => recoveryListeners.delete(listener);
}

export function markGuestSessionUnavailable() {
  setRecoveryRequired(true);
}

export async function recoverGuestSession() {
  let response;
  try {
    response = await globalThis.fetch(`${API_BASE}/guest/session/recover`, {
      method: "POST",
      credentials: "include",
    });
  } catch {
    throw new Error("Could not reach the server to recover the guest session.");
  }
  if (!response.ok) {
    throw new Error(`Guest session recovery failed (error ${response.status}).`);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("The server returned an invalid guest recovery response.");
  }
  if (data?.active !== true) {
    throw new Error("The server did not confirm guest session recovery.");
  }
  setRecoveryRequired(false);
  return data;
}
