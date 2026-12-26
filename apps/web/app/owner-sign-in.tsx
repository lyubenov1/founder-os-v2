"use client";

import { Diamond } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { csrfHeader } from "../src/csrf";

export function OwnerSignIn({
  sessionUnavailable = false,
}: {
  sessionUnavailable?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  // Set only after mount, when hydration has attached the submit handler.
  // Before that, the native form would submit to the JSON route, which rejects
  // it, so the button is disabled. Automated checks wait for this signal.
  const [hydrated, setHydrated] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setHydrated(true);
  }, []);
  const [message, setMessage] = useState(
    sessionUnavailable
      ? "The owner session could not be checked. Check the local database, then reload this page."
      : "",
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const code = new FormData(form).get("code");
    form.reset();
    setBusy(true);
    setMessage("");

    try {
      const response = await fetch("/api/auth/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/json", [csrfHeader]: "1" },
        body: JSON.stringify({
          code: typeof code === "string" ? code.trim() : "",
        }),
      });
      if (response.ok) {
        const { onboardingPending } = (await response.json()) as {
          onboardingPending: boolean;
        };
        if (onboardingPending) window.location.replace("/onboarding");
        else window.location.reload();
        return;
      }
      if (response.status === 401 || response.status === 400)
        setMessage(
          "That code is invalid or expired. Generate a new one in your terminal.",
        );
      else if (response.status === 429)
        setMessage("Too many attempts. Try again in a minute.");
      else setMessage("Could not sign in. Check your code and local services.");
    } catch {
      setMessage(
        "Could not reach FounderOS. Check that the local web server is running.",
      );
    }
    setBusy(false);
    // A clicked button was disabled while waiting; the emptied field is next.
    input.current?.focus();
  }

  return (
    <main className="sign-in">
      <section className="panel sign-in-panel" aria-labelledby="sign-in-title">
        <div className="wordmark">
          <span className="brand-icon">
            <Diamond size={17} aria-hidden="true" />
          </span>
          FounderOS
        </div>
        <h1 id="sign-in-title">Sign in to your workspace</h1>
        <p>
          Run <code>pnpm auth:code</code> in your FounderOS terminal and paste
          the code here.
        </p>
        <form
          method="post"
          action="/api/auth/sign-in"
          data-hydrated={hydrated ? "true" : undefined}
          onSubmit={(event) => void submit(event)}
        >
          <label htmlFor="code">One-time code</label>
          <input
            ref={input}
            id="code"
            name="code"
            type="password"
            autoComplete="one-time-code"
            required
          />
          <button
            className="primary-button"
            type="submit"
            disabled={busy || !hydrated}
          >
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
        <div className="form-message" role="status">
          {message}
        </div>
      </section>
    </main>
  );
}
