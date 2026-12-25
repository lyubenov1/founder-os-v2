"use client";

import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTransition } from "react";

export function RefreshStatus() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <button
      className="secondary-button"
      type="button"
      aria-disabled={pending}
      onClick={() => {
        if (!pending) startTransition(() => router.refresh());
      }}
    >
      <RefreshCw size={15} aria-hidden="true" />
      {pending ? "Checking status…" : "Refresh status"}
    </button>
  );
}
