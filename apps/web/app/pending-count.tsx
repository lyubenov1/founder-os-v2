"use client";

import { useEffect, useState } from "react";

/** Tells the sidebar that a decision was just recorded. */
export const approvalsChanged = "founderos:approvals-changed";

/** The number of approvals waiting. Shows nothing when it is not known. */
export function PendingCount({ project }: { project: string }) {
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    let current = true;
    async function load() {
      let value: number | null = null;
      try {
        const query = project ? `?project=${encodeURIComponent(project)}` : "";
        const response = await fetch(`/api/history/approvals/count${query}`);
        if (response.ok)
          value = ((await response.json()) as { pending: number }).pending;
      } catch {
        value = null;
      }
      if (current) setCount(value);
    }
    void load();
    const timer = setInterval(() => void load(), 10_000);
    const changed = () => void load();
    window.addEventListener(approvalsChanged, changed);
    return () => {
      current = false;
      clearInterval(timer);
      window.removeEventListener(approvalsChanged, changed);
    };
  }, [project]);

  if (!count) return null;
  return (
    <span className="nav-count">
      {count}
      <span className="visually-hidden"> pending</span>
    </span>
  );
}
