"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { chatRequest, requestErrorText } from "../src/chat/client";

export type Loaded<T> =
  | { status: "loading" }
  | { status: "ready"; data: T; stale: string }
  | { status: "error"; message: string };

/**
 * Loads a history API path. A failed refresh keeps what is shown and says so.
 * The project is added from the page URL.
 */
export function useHistory<T>(path: string, refreshMs?: number) {
  const [state, setState] = useState<Loaded<T>>({ status: "loading" });
  const latest = useRef(0);
  const pending = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    pending.current += 1;
    const result = await chatRequest<T>("GET", path);
    pending.current -= 1;
    if (request !== latest.current) return;
    setState((current) => {
      if (result.ok) return { status: "ready", data: result.data, stale: "" };
      const message = requestErrorText(result);
      return current.status === "ready" && result.status !== 404
        ? { ...current, stale: message }
        : { status: "error", message };
    });
  }, [path]);

  // A timed refresh waits for a slow request instead of replacing it.
  const refresh = useCallback(async () => {
    if (pending.current === 0) await load();
  }, [load]);

  useEffect(() => {
    setState({ status: "loading" });
    void load();
  }, [load]);
  useEffect(() => {
    if (!refreshMs) return;
    const timer = setInterval(() => void refresh(), refreshMs);
    return () => clearInterval(timer);
  }, [refresh, refreshMs]);

  return { state, reload: load, refresh };
}
