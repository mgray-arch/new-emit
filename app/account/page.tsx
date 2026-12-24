"use client";

import { useEffect, useState } from "react";
import Shell from "@/components/shell";

export default function AccountPage() {
  const [readOnly, setReadOnly] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [emailEnabled, setEmailEnabled] = useState<boolean | null>(null);
  const [emailMessage, setEmailMessage] = useState("");
  const [emailError, setEmailError] = useState("");
  const [emailPending, setEmailPending] = useState(false);

  useEffect(() => {
    fetch("/api/me")
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        setReadOnly(Boolean(body?.readOnly));
        if (body && typeof body.messageEmailEnabled === "boolean") setEmailEnabled(body.messageEmailEnabled);
      })
      .catch(() => setReadOnly(false));
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (readOnly) {
      setError("View-as is read-only. Switch back to Select view to change anything.");
      return;
    }
    setPending(true);
    setMessage("");
    setError("");
    const response = await fetch("/api/me/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const body = await response.json().catch(() => ({}));
    setPending(false);
    if (!response.ok) {
      setError(body.error || "Could not change the password");
      return;
    }
    setCurrentPassword("");
    setNewPassword("");
    setMessage("Password changed. Use it the next time you sign in.");
  }

  async function setMessageEmail(enabled: boolean) {
    if (readOnly) {
      setEmailError("View-as is read-only. Switch back to Select view to change anything.");
      return;
    }
    const previous = emailEnabled;
    setEmailEnabled(enabled);
    setEmailPending(true);
    setEmailMessage("");
    setEmailError("");
    const response = await fetch("/api/me/message-email", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    const body = await response.json().catch(() => ({}));
    setEmailPending(false);
    if (!response.ok) {
      setEmailEnabled(previous);
      setEmailError(body.error || "Could not save that setting");
      return;
    }
    setEmailEnabled(Boolean(body.messageEmailEnabled));
    setEmailMessage(body.messageEmailEnabled ? "Message emails are on." : "Message emails are off.");
  }

  return (
    <Shell>
      <main className="page">
        <h1>Account</h1>
        <p className="lede">Password and message emails for this account.</p>
        {readOnly ? <p className="error">View-as is read-only. This preview cannot change the account.</p> : null}

        <h2>PASSWORD</h2>
        <p className="lede">Change the password for this account. Use at least 10 characters.</p>
        <form onSubmit={submit} style={{ maxWidth: 420 }}>
          {error && <p className="error">{error}</p>}
          {message && <p className="mini">{message}</p>}
          <div className="field">
            <label htmlFor="current-password">Current password</label>
            <input
              id="current-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="new-password">New password</label>
            <input
              id="new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              required
              minLength={10}
            />
          </div>
          <button className="btn" type="submit" disabled={pending || readOnly}>
            {pending ? "Saving…" : "Change password"}
          </button>
        </form>

        <h2>MESSAGE EMAILS</h2>
        <p className="lede">
          When someone posts in Messages, you get one email with the full note. Reply to that email to post back in the
          same thread. This is on until you turn it off.
        </p>
        {emailError && <p className="error">{emailError}</p>}
        {emailMessage && <p className="mini">{emailMessage}</p>}
        {emailEnabled === null ? (
          <p className="mini">Loading…</p>
        ) : (
          <label className="check-row">
            <input
              type="checkbox"
              checked={emailEnabled}
              disabled={readOnly || emailPending}
              onChange={(event) => void setMessageEmail(event.target.checked)}
            />
            <span>Email me when someone posts in Messages</span>
          </label>
        )}
      </main>
    </Shell>
  );
}
