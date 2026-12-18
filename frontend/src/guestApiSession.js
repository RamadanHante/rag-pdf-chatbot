import { getSupabaseClient, isSupabaseConfigured } from "./auth/supabaseClient.js";
import { isExplicitGuestMode } from "./auth/selectedMode.js";
import { API_BASE_URL } from "./config.js";

const recoveryListeners = new Set();
const GUEST_SESSION_AUTH_ERROR =
  /guest session.*\b(?:required|missing|invalid|unavailable|expired)\b|\b(?:missing|invalid|expired)\b.*guest session/i;
let recoveryRequired = false;
let recoveryPromise = null;
let previousSessionUnavailable = false;
const recoveryNoticeListeners = new Set();

export function createGuestSessionGuard({
  supabaseConfigured = isSupabaseConfigured,
  supabaseClientProvider = getSupabaseClient,
  fetchImpl = (...args) => globalThis.fetch(...args),
  apiBase = API_BASE_URL,
} = {}) {
  let guestSessionReady = false;
  let guestSessionPromise = null;

  const ensureGuestSession = async function () {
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
          if (GUEST_SESSION_AUTH_ERROR.test(message)) {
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

  ensureGuestSession.invalidate = () => {
    guestSessionReady = false;
  };
  return ensureGuestSession;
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

export function subscribeGuestSessionRecoveryNotice(listener) {
  recoveryNoticeListeners.add(listener);
  listener(previousSessionUnavailable);
  return () => recoveryNoticeListeners.delete(listener);
}

function setPreviousSessionUnavailable(unavailable) {
  previousSessionUnavailable = unavailable;
  recoveryNoticeListeners.forEach((listener) => listener(unavailable));
}

export function markGuestSessionUnavailable(
  status,
  message,
  isGuestRequest,
) {
  if (
    !isGuestRequest ||
    status !== 401 ||
    typeof message !== "string" ||
    !GUEST_SESSION_AUTH_ERROR.test(message)
  ) {
    return;
  }
  ensureGuestSession.invalidate();
  setRecoveryRequired(true);
}

export async function recoverGuestSession() {
  if (!recoveryPromise) {
    recoveryPromise = (async () => {
      let response;
      try {
        response = await globalThis.fetch(`${API_BASE_URL}/guest/session/recover`, {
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
      setPreviousSessionUnavailable(data.previous_session_unavailable !== false);
      setRecoveryRequired(false);
      return data;
    })();
  }

  const pendingRecovery = recoveryPromise;
  try {
    return await pendingRecovery;
  } finally {
    if (recoveryPromise === pendingRecovery) recoveryPromise = null;
  }
}
