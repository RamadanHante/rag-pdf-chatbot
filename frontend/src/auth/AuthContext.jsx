import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { createAuthService } from "./authService.js";
import {
  isExplicitGuestMode,
  setExplicitGuestMode,
} from "./selectedMode.js";
import {
  clearStoredSupabaseSession,
  getSupabaseClient,
  isSupabaseConfigured,
  supabaseConfigurationError,
} from "./supabaseClient.js";

const GUEST_AUTH = {
  configured: false,
  initializing: false,
  busy: false,
  user: null,
  error: "",
  signIn: async () => {
    throw new Error("Accounts are unavailable. You can continue as a guest.");
  },
  signUp: async () => {
    throw new Error("Accounts are unavailable. You can continue as a guest.");
  },
  signOut: async () => {
    throw new Error("Accounts are unavailable. You can continue as a guest.");
  },
};

const AuthContext = createContext(GUEST_AUTH);

export async function signOutToGuestMode({
  signOut,
  setGuestModeOverride,
  setSnapshot,
}) {
  setExplicitGuestMode(true);
  setGuestModeOverride(true);
  try {
    return await signOut();
  } finally {
    setSnapshot((current) => ({
      ...current,
      user: null,
      restoreFailed: false,
      error: "",
    }));
  }
}

export function AuthProvider({ children }) {
  const serviceRef = useRef(null);
  const [snapshot, setSnapshot] = useState({
    configured: isSupabaseConfigured,
    initializing: isSupabaseConfigured,
    busy: false,
    user: null,
    error: supabaseConfigurationError,
    restoreFailed: false,
  });
  const [guestModeOverride, setGuestModeOverride] = useState(false);

  useEffect(() => {
    let active = true;
    let service = null;
    let unsubscribe = () => {};

    const initialize = async () => {
      try {
        const client = await getSupabaseClient();
        if (!active) return;
        service = createAuthService(
          client,
          supabaseConfigurationError,
          clearStoredSupabaseSession,
        );
        serviceRef.current = service;
        setSnapshot(service.getSnapshot());
        unsubscribe = service.subscribe((nextSnapshot) => {
          if (nextSnapshot.user && !isExplicitGuestMode()) {
            setGuestModeOverride(false);
          }
          setSnapshot(nextSnapshot);
        });
        await service.initialize();
      } catch {
        if (active) {
          setSnapshot((current) => ({
            ...current,
            initializing: false,
            restoreFailed: true,
            error: "Could not initialize sign-in. You can continue as a guest.",
          }));
        }
      }
    };

    void initialize();
    return () => {
      active = false;
      unsubscribe();
      service?.dispose();
      if (serviceRef.current === service) serviceRef.current = null;
    };
  }, []);

  const invoke = useCallback((method, ...args) => {
    const service = serviceRef.current;
    if (!service) {
      throw new Error(
        supabaseConfigurationError ||
          "Sign-in is still initializing. Please try again in a moment.",
      );
    }
    return service[method](...args);
  }, []);

  const signIn = async (...args) => {
    const result = await invoke("signIn", ...args);
    setExplicitGuestMode(false);
    setGuestModeOverride(false);
    if (serviceRef.current) setSnapshot(serviceRef.current.getSnapshot());
    return result;
  };
  const signUp = async (...args) => {
    const result = await invoke("signUp", ...args);
    if (result?.session) {
      setExplicitGuestMode(false);
      setGuestModeOverride(false);
      if (serviceRef.current) setSnapshot(serviceRef.current.getSnapshot());
    }
    return result;
  };
  const signOut = async (...args) => {
    return signOutToGuestMode({
      signOut: () => invoke("signOut", ...args),
      setGuestModeOverride,
      setSnapshot,
    });
  };

  const value = {
    ...snapshot,
    user: guestModeOverride ? null : snapshot.user,
    guestModeOverride,
    continueAsGuest: () => {
      setExplicitGuestMode(true);
      setGuestModeOverride(true);
      setSnapshot((current) => ({
        ...current,
        user: null,
        restoreFailed: false,
        error: "",
      }));
    },
    signIn,
    signUp,
    signOut,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  return useContext(AuthContext);
}
