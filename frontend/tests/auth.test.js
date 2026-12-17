import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./createTestServer.js";

const server = await createTestServer();

try {
  const { createAuthService } = await server.ssrLoadModule("/src/auth/authService.js");
  const { signOutToGuestMode } = await server.ssrLoadModule("/src/auth/AuthContext.jsx");
  const {
    clearSupabaseSessionKeys,
  } = await server.ssrLoadModule("/src/auth/supabaseClient.js");
  const {
    default: AccountMenu,
    getLogoutMessage,
  } = await server.ssrLoadModule("/src/components/AccountMenu.jsx");
  const selectedMode = await server.ssrLoadModule("/src/auth/selectedMode.js");
  const supabaseConfig = await server.ssrLoadModule("/src/auth/supabaseClient.js");
  let requestCount = 0;
  if (!supabaseConfig.isSupabaseConfigured) {
    assert.equal(await supabaseConfig.getSupabaseClient(), null);
  }
  const guestService = createAuthService(null);
  const unsubscribeGuest = guestService.subscribe(() => {});
  await guestService.initialize();
  assert.equal(guestService.getSnapshot().configured, false);
  assert.equal(guestService.getSnapshot().initializing, false);
  await assert.rejects(guestService.signIn("person@example.com", "password"), /not configured|unavailable/i);
  unsubscribeGuest();
  guestService.dispose();
  assert.equal(requestCount, 0);

  const signedInUser = { id: "user-1", email: "person@example.com" };
  const storageKey = "sb-project-ref-auth-token";
  const storageEntries = new Map([
    ["documind-guest-data", "guest-data"],
    ["sb-another-project-auth-token", "other-project-session"],
    ["unrelated-setting", "preserve-me"],
  ]);
  const authStorage = {
    getItem(key) {
      return storageEntries.get(key) || null;
    },
    setItem(key, value) {
      storageEntries.set(key, value);
    },
    removeItem(key) {
      storageEntries.delete(key);
    },
  };
  const seedSupabaseSession = () => {
    authStorage.setItem(storageKey, "session");
    authStorage.setItem(`${storageKey}-code-verifier`, "verifier");
    authStorage.setItem(`${storageKey}-user`, "user");
  };
  const supabaseSessionKeysRemain = () =>
    [storageKey, `${storageKey}-code-verifier`, `${storageKey}-user`]
      .some((key) => storageEntries.has(key));
  seedSupabaseSession();
  const listeners = new Set();
  const calls = [];
  let currentSession = { user: signedInUser };
  let signOutResponseError = null;
  let signOutThrownError = null;
  let localSessionClearCount = 0;
  const client = {
    auth: {
      async getSession() {
        requestCount += 1;
        calls.push("getSession");
        return {
          data: { session: supabaseSessionKeysRemain() ? currentSession : null },
          error: null,
        };
      },
      onAuthStateChange(listener) {
        listeners.add(listener);
        return {
          data: {
            subscription: {
              unsubscribe() {
                listeners.delete(listener);
              },
            },
          },
        };
      },
      async signInWithPassword(credentials) {
        requestCount += 1;
        calls.push(["signIn", credentials]);
        currentSession = { user: signedInUser };
        seedSupabaseSession();
        listeners.forEach((listener) => listener("SIGNED_IN", currentSession));
        return { data: { user: signedInUser, session: currentSession }, error: null };
      },
      async signUp(credentials) {
        requestCount += 1;
        calls.push(["signUp", credentials]);
        return { data: { user: signedInUser, session: null }, error: null };
      },
      async signOut() {
        requestCount += 1;
        calls.push("signOut");
        if (signOutThrownError) throw signOutThrownError;
        if (signOutResponseError) {
          return { data: {}, error: signOutResponseError };
        }
        currentSession = null;
        clearSupabaseSessionKeys(authStorage, storageKey);
        listeners.forEach((listener) => listener("SIGNED_OUT", null));
        return { data: {}, error: null };
      },
    },
  };
  const service = createAuthService(client, "", () => {
    localSessionClearCount += 1;
    clearSupabaseSessionKeys(authStorage, storageKey);
  });
  await service.initialize();
  assert.equal(service.getSnapshot().user.email, "person@example.com");
  assert.equal(service.getSnapshot().initializing, false);

  await service.signIn("person@example.com", "secret");
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { origin: "http://localhost:5173" } },
  });
  await service.signUp("new@example.com", "secret");
  if (originalWindow) {
    Object.defineProperty(globalThis, "window", originalWindow);
  } else {
    delete globalThis.window;
  }
  const successfulLogout = await service.signOut();
  assert.equal(successfulLogout.remoteSignOutFailed, false);
  assert.equal(service.getSnapshot().user, null);
  assert.equal(supabaseSessionKeysRemain(), false);
  assert.equal(storageEntries.get("documind-guest-data"), "guest-data");
  assert.equal(storageEntries.get("sb-another-project-auth-token"), "other-project-session");
  assert.equal(storageEntries.get("unrelated-setting"), "preserve-me");

  signOutResponseError = new Error("Auth session missing!");
  const missingSessionLogout = await service.signOut();
  assert.equal(missingSessionLogout.remoteSignOutFailed, true);
  assert.equal(service.getSnapshot().user, null);

  signOutResponseError = null;
  currentSession = { user: signedInUser };
  seedSupabaseSession();
  signOutThrownError = new Error("Auth service unavailable");
  const unavailableServiceLogout = await service.signOut();
  assert.equal(unavailableServiceLogout.remoteSignOutFailed, true);
  assert.equal(service.getSnapshot().user, null);
  assert.equal(supabaseSessionKeysRemain(), false);
  assert.equal(localSessionClearCount, 3);
  assert.match(getLogoutMessage(unavailableServiceLogout), /could not confirm server-side sign-out/i);
  assert.match(getLogoutMessage(successfulLogout), /You have been signed out/);
  assert.equal(storageEntries.get("documind-guest-data"), "guest-data");
  assert.equal(storageEntries.get("sb-another-project-auth-token"), "other-project-session");
  assert.equal(storageEntries.get("unrelated-setting"), "preserve-me");

  let guestModeOverride = false;
  let authSnapshot = {
    user: signedInUser,
    restoreFailed: true,
    error: "stale session",
  };
  await assert.rejects(
    signOutToGuestMode({
      async signOut() {
        throw new Error("Auth session missing!");
      },
      setGuestModeOverride(value) {
        guestModeOverride = value;
      },
      setSnapshot(update) {
        authSnapshot = update(authSnapshot);
      },
    }),
    /Auth session missing/,
  );
  assert.equal(selectedMode.isExplicitGuestMode(), true);
  assert.equal(guestModeOverride, true);
  assert.equal(authSnapshot.user, null);
  assert.equal(authSnapshot.restoreFailed, false);
  assert.equal(authSnapshot.error, "");
  selectedMode.setExplicitGuestMode(false);

  assert.deepEqual(calls, [
    "getSession",
    ["signIn", { email: "person@example.com", password: "secret" }],
    ["signUp", {
      email: "new@example.com",
      password: "secret",
      options: { emailRedirectTo: "http://localhost:5173" },
    }],
    "signOut",
    "signOut",
    "signOut",
  ]);
  service.dispose();
  assert.equal(listeners.size, 0);

  const errorService = createAuthService({
    auth: {
      async getSession() {
        return { data: { session: null }, error: null };
      },
      onAuthStateChange() {
        return { data: { subscription: { unsubscribe() {} } } };
      },
      async signInWithPassword() {
        return { data: null, error: new Error("Invalid login credentials") };
      },
    },
  });
  await errorService.initialize();
  await assert.rejects(errorService.signIn("person@example.com", "wrong"), /Invalid login credentials/);
  assert.equal(errorService.getSnapshot().busy, false);
  errorService.dispose();

  const restoreFailureService = createAuthService({
    auth: {
      async getSession() {
        return { data: { session: null }, error: new Error("offline") };
      },
      onAuthStateChange() {
        return { data: { subscription: { unsubscribe() {} } } };
      },
    },
  });
  await restoreFailureService.initialize();
  assert.equal(restoreFailureService.getSnapshot().restoreFailed, true);
  restoreFailureService.dispose();

  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => null, setItem() {} },
  });
  const guestHtml = renderToStaticMarkup(React.createElement(AccountMenu));
  assert.match(guestHtml, /Sign up \/ Log in/);
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  } else {
    delete globalThis.localStorage;
  }

  console.log("Optional auth guest mode, session restoration, signup, login, logout, and error checks passed.");
} finally {
  await server.close();
}
