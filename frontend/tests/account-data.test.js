import assert from "node:assert/strict";
import { createTestServer } from "./createTestServer.js";

const server = await createTestServer();

try {
  const accountData = await server.ssrLoadModule("/src/services/accountData.js");
  const { createGuestSessionGuard } = await server.ssrLoadModule(
    "/src/guestApiSession.js",
  );
  const guestSession = await server.ssrLoadModule("/src/guestApiSession.js");
  const { setExplicitGuestMode } = await server.ssrLoadModule(
    "/src/auth/selectedMode.js",
  );
  const signedInClient = {
    auth: {
      async getSession() {
        return { data: { session: { user: { id: "account-a" } } }, error: null };
      },
    },
  };
  assert.equal(
    await accountData.getOptionalAccountClient(async () => signedInClient),
    signedInClient,
  );
  setExplicitGuestMode(true);
  try {
    assert.equal(
      await accountData.getOptionalAccountClient(async () => {
        throw new Error("Guest mode must not query account storage.");
      }),
      null,
    );
  } finally {
    setExplicitGuestMode(false);
  }
  assert.equal(
    await accountData.getOptionalAccountClient(async () => ({
      auth: {
        async getSession() {
          return { data: { session: null }, error: null };
        },
      },
    })),
    null,
  );
  await assert.rejects(
    accountData.getOptionalAccountClient(async () => ({
      auth: {
        async getSession() {
          return { data: { session: null }, error: new Error("offline") };
        },
      },
    })),
    /Could not verify the account session/,
  );

  let bootstrapCalls = 0;
  const ensureGuestSession = createGuestSessionGuard({
    supabaseConfigured: true,
    supabaseClientProvider: async () => {
      throw new Error("auth service unavailable");
    },
    apiBase: "https://example.test/api",
    fetchImpl: async (url, options) => {
      bootstrapCalls += 1;
      assert.equal(url, "https://example.test/api/guest/session");
      assert.equal(options.credentials, "include");
      return { ok: true };
    },
  });
  setExplicitGuestMode(true);
  try {
    await ensureGuestSession();
  } finally {
    setExplicitGuestMode(false);
  }
  assert.equal(bootstrapCalls, 1);

  const recoveryEvents = [];
  const unsubscribe = guestSession.subscribeGuestSessionRecovery((required) =>
    recoveryEvents.push(required),
  );
  const expiredSessionGuard = createGuestSessionGuard({
    apiBase: "https://example.test/api",
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      async json() {
        return { detail: "The guest session is unavailable or expired." };
      },
    }),
  });
  await assert.rejects(expiredSessionGuard(), /unavailable or expired/i);
  assert.equal(recoveryEvents.at(-1), true);

  const originalFetch = globalThis.fetch;
  let recoveryOptions;
  let recoveryFetches = 0;
  let recoveryNotice;
  const unsubscribeNotice =
    guestSession.subscribeGuestSessionRecoveryNotice((unavailable) => {
      recoveryNotice = unavailable;
    });
  globalThis.fetch = async (url, options) => {
    assert.match(url, /\/guest\/session\/recover$/);
    recoveryOptions = options;
    recoveryFetches += 1;
    await new Promise((resolve) => setTimeout(resolve, 0));
    return {
      ok: true,
      async json() {
        return { active: true, previous_session_unavailable: true };
      },
    };
  };
  try {
    const [firstRecovery, concurrentRecovery] = await Promise.all([
      guestSession.recoverGuestSession(),
      guestSession.recoverGuestSession(),
    ]);
    assert.deepEqual(firstRecovery, concurrentRecovery);
  } finally {
    globalThis.fetch = originalFetch;
    unsubscribe();
    unsubscribeNotice();
  }
  assert.equal(recoveryOptions.method, "POST");
  assert.equal(recoveryOptions.credentials, "include");
  assert.equal(recoveryFetches, 1);
  assert.equal(recoveryNotice, true);
  assert.equal(recoveryEvents.at(-1), false);

  console.log("Account storage selection, fail-closed session errors, and explicit guest recovery checks passed.");
} finally {
  await server.close();
}
