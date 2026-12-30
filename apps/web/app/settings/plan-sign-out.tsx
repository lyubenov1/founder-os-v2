"use client";

import { useState } from "react";
import { useReady } from "../use-ready";
import { csrfHeader } from "../../src/csrf";

export function PlanSignOut() {
  const [busy, setBusy] = useState(false);
  const mounted = useReady();

  async function signOut() {
    setBusy(true);
    try {
      const response = await fetch("/api/codex-plan/sign-out", {
        method: "POST",
        headers: { [csrfHeader]: "1" },
      });
      window.location.href = response.url || "/settings";
    } catch {
      window.location.reload();
    }
  }

  return (
    <button
      className="secondary-button"
      disabled={busy || !mounted}
      onClick={() => void signOut()}
    >
      Sign out of ChatGPT plan
    </button>
  );
}
