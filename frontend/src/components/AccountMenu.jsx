import { useState } from "react";
import { useAuth } from "../auth/AuthContext.jsx";
import GuestDataImport from "./GuestDataImport.jsx";

export function getLogoutMessage(result) {
  return result?.remoteSignOutFailed
    ? "You have been signed out on this device, but the authentication service could not confirm server-side sign-out. Your guest data remains on this device."
    : "You have been signed out. Your guest data remains on this device.";
}

export default function AccountMenu() {
  const {
    busy,
    configured,
    error: authStatusError,
    restoreFailed,
    guestModeOverride,
    continueAsGuest,
    initializing,
    signIn,
    signOut,
    signUp,
    user,
  } = useAuth();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [importOpen, setImportOpen] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setError("");
    setMessage("");
    try {
      let authenticated = false;
      if (mode === "signup") {
        const data = await signUp(email.trim(), password);
        if (!data?.session) {
          setMessage("Check your email for a confirmation link, then sign in.");
        } else {
          authenticated = true;
        }
      } else {
        await signIn(email.trim(), password);
        authenticated = true;
      }
      setPassword("");
      if (authenticated) close();
    } catch (authError) {
      setError(
        authError instanceof Error
          ? authError.message
          : "Authentication failed. Please try again.",
      );
    }
  };

  const logout = async () => {
    setError("");
    setMessage("");
    try {
      const result = await signOut();
      setMessage(getLogoutMessage(result));
    } catch (authError) {
      setError(
        authError instanceof Error
          ? authError.message
          : "Sign out failed. Please try again.",
      );
    }
  };

  const close = () => {
    setOpen(false);
    setImportOpen(false);
    setError("");
    setMessage("");
  };

  return (
    <>
      <button
        className="btn account-trigger"
        type="button"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        disabled={initializing}
      >
        {initializing ? "Loading…" : user ? (user.email || "Account") : "Sign up / Log in"}
      </button>
      {open && (
        <div className="account-overlay" onMouseDown={(event) => {
          if (event.target === event.currentTarget) close();
        }}>
          <section
            className="account-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="account-title"
          >
            <header className="account-panel-header">
              <div>
                <span className="eyebrow">DocuMind account</span>
                <h2 id="account-title">{user ? "Your account" : mode === "signup" ? "Create account" : "Log in"}</h2>
              </div>
              <button className="icon-btn" type="button" aria-label="Close account panel" onClick={close}>
                ×
              </button>
            </header>

            {!configured ? (
              <div className="account-message">
                <p>{authStatusError || "Sign-in is not configured yet. You can continue using DocuMind as a guest."}</p>
              </div>
            ) : user ? (
              <div className="account-message">
                <p>Signed in as <strong>{user.email || "DocuMind account"}</strong>.</p>
                <p className="muted small">
                  Documents, PDF chat, Agent conversations, preferences, Quiz, and Coder
                  data sync to your account when the documented Supabase migrations and
                  private Storage setup are applied. Existing guest data is kept separately.
                </p>
                <button
                  className="btn"
                  type="button"
                  onClick={() => setImportOpen((current) => !current)}
                  aria-expanded={importOpen}
                >
                  {importOpen ? "Close guest data import" : "Preview guest data to import"}
                </button>
                {importOpen && (
                  <GuestDataImport
                    accountId={user.id}
                    onClose={() => setImportOpen(false)}
                  />
                )}
                <button className="btn danger" type="button" onClick={logout} disabled={busy}>
                  {busy ? "Signing out…" : "Log out"}
                </button>
              </div>
            ) : (
              <>
                {restoreFailed && !guestModeOverride && (
                  <div className="account-message">
                    <p>{authStatusError || "Your saved sign-in session could not be verified."}</p>
                    <button className="btn" type="button" onClick={continueAsGuest}>
                      Continue as guest
                    </button>
                  </div>
                )}
                <div className="account-mode-tabs" role="tablist" aria-label="Account action">
                  <button
                    className={"btn" + (mode === "login" ? " primary" : "")}
                    type="button"
                    role="tab"
                    aria-selected={mode === "login"}
                    onClick={() => { setMode("login"); setError(""); setMessage(""); }}
                  >
                    Log in
                  </button>
                  <button
                    className={"btn" + (mode === "signup" ? " primary" : "")}
                    type="button"
                    role="tab"
                    aria-selected={mode === "signup"}
                    onClick={() => { setMode("signup"); setError(""); setMessage(""); }}
                  >
                    Sign up
                  </button>
                </div>
                <form className="account-form" onSubmit={submit}>
                  <label>
                    Email
                    <input
                      type="email"
                      autoComplete="email"
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      required
                      disabled={busy}
                    />
                  </label>
                  <label>
                    Password
                    <input
                      type="password"
                      autoComplete={mode === "signup" ? "new-password" : "current-password"}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      required
                      disabled={busy}
                    />
                  </label>
                  <button className="btn primary" type="submit" disabled={busy}>
                    {busy ? "Please wait…" : mode === "signup" ? "Create account" : "Log in"}
                  </button>
                </form>
              </>
            )}

            {error && <p className="account-feedback error" role="alert">{error}</p>}
            {!error && !restoreFailed && configured && authStatusError && (
              <p className="account-feedback error" role="alert">{authStatusError}</p>
            )}
            {message && <p className="account-feedback success" role="status">{message}</p>}
          </section>
        </div>
      )}
    </>
  );
}
