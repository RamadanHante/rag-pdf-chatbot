export function createAuthService(
  client,
  configurationError = "",
  clearLocalSession = () => {},
) {
  let snapshot = {
    configured: Boolean(client),
    initializing: Boolean(client),
    busy: false,
    user: null,
    error: configurationError,
    restoreFailed: false,
  };
  let authSubscription = null;
  let eventVersion = 0;
  let lifecycleVersion = 0;
  const listeners = new Set();

  const publish = (changes) => {
    snapshot = { ...snapshot, ...changes };
    listeners.forEach((listener) => listener(snapshot));
  };

  const setSession = (session) => {
    publish({ user: session?.user || null, restoreFailed: false });
  };

  const requireClient = () => {
    if (!client) {
      throw new Error(
        configurationError ||
          "Accounts are unavailable because Supabase is not configured. You can continue as a guest.",
      );
    }
  };

  return {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async initialize() {
      if (!client) {
        publish({ initializing: false });
        return;
      }

      const thisLifecycle = ++lifecycleVersion;
      const versionAtStart = eventVersion;
      const { data: subscriptionData } = client.auth.onAuthStateChange(
        (_event, session) => {
          eventVersion += 1;
          if (thisLifecycle === lifecycleVersion) setSession(session);
        },
      );
      authSubscription = subscriptionData?.subscription || null;

      const { data, error } = await client.auth.getSession();
      if (thisLifecycle !== lifecycleVersion) return;
      if (error) {
        publish({
          initializing: false,
          restoreFailed: true,
          error: "Could not restore your sign-in session. You can continue as a guest or sign in again.",
        });
      } else {
        if (eventVersion === versionAtStart) setSession(data?.session);
        publish({ initializing: false, restoreFailed: false });
      }
    },

    async signIn(email, password) {
      requireClient();
      publish({ busy: true, error: "", restoreFailed: false });
      try {
        const result = await client.auth.signInWithPassword({ email, password });
        if (result.error) throw result.error;
        if (result.data?.session) setSession(result.data.session);
        return result.data;
      } finally {
        publish({ busy: false });
      }
    },

    async signUp(email, password) {
      requireClient();
      publish({ busy: true, error: "", restoreFailed: false });
      try {
        const result = await client.auth.signUp({
          email,
          password,
          options: {
            emailRedirectTo: window.location.origin,
          },
        });
        if (result.error) throw result.error;
        if (result.data?.session) setSession(result.data.session);
        return result.data;
      } finally {
        publish({ busy: false });
      }
    },

    async signOut() {
      requireClient();
      publish({ busy: true, error: "", restoreFailed: false });
      try {
        let result = null;
        let remoteSignOutFailed = false;
        try {
          result = await client.auth.signOut();
          remoteSignOutFailed = Boolean(result?.error);
        } catch {
          remoteSignOutFailed = true;
        }

        let cleanupError = null;
        try {
          clearLocalSession();
        } catch (error) {
          cleanupError = error;
        }
        setSession(null);
        if (cleanupError) throw cleanupError;
        return {
          data: result?.data ?? null,
          remoteSignOutFailed,
        };
      } finally {
        publish({ busy: false });
      }
    },

    dispose() {
      lifecycleVersion += 1;
      authSubscription?.unsubscribe();
      authSubscription = null;
      listeners.clear();
    },
  };
}
