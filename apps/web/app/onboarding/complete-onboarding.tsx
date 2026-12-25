"use client";

import { useEffect, useState } from "react";
import { csrfHeader } from "../../src/csrf";

export function CompleteOnboarding({
  workspaceAvailable,
}: {
  workspaceAvailable: boolean;
}) {
  const [action, setAction] = useState<"finish" | "skip" | null>(null);
  const [message, setMessage] = useState("");
  // A click before the page script is ready would be lost.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  async function complete(nextAction: "finish" | "skip") {
    if (action !== null || (nextAction === "finish" && !workspaceAvailable))
      return;
    setAction(nextAction);
    setMessage("");
    try {
      const response = await fetch("/api/onboarding", {
        method: "PUT",
        headers: { [csrfHeader]: "1" },
      });
      if (response.ok || response.status === 401) {
        window.location.replace("/");
        return;
      }
    } catch {
      // The same action can safely be retried if the response was lost.
    }
    setMessage(
      "Could not save your choice. Check the local web app and database, then try again.",
    );
    setAction(null);
  }

  return (
    <>
      <div className="onboarding-actions">
        <button
          className="primary-button"
          type="button"
          disabled={!mounted}
          aria-disabled={action !== null || !workspaceAvailable}
          onClick={() => void complete("finish")}
        >
          {action === "finish" ? "Finishing…" : "Finish setup"}
        </button>
        <button
          className="secondary-button"
          type="button"
          disabled={!mounted}
          aria-disabled={action !== null}
          onClick={() => void complete("skip")}
        >
          {action === "skip" ? "Skipping…" : "Skip for now"}
        </button>
      </div>
      <p className="form-message" role="status">
        {message}
      </p>
    </>
  );
}
