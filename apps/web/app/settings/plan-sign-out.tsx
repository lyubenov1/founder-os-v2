"use client";

import { useEffect, useState } from "react";
import { csrfHeader } from "../../src/csrf";

export function PlanSignOut() {
  const [busy, setBusy] = useState(false);
  // A click before the page script is ready would be lost.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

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
