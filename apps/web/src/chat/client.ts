import { csrfHeader } from "../csrf";

/*
 * Browser calls to the chat API. Mutations send the same-origin
 * header. A refusal keeps the API's typed code so the UI can explain it.
 */

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | {
      ok: false;
      status: number;
      code: string;
      message: string | null;
      state: string | null;
      /** What changed, when a run cannot be repeated without confirmation. */
      problems?: unknown;
    };

/**
 * Adds the project the page is showing, so the server can refuse records of
 * any other project.
 */
export function scopedPath(path: string) {
  if (typeof window === "undefined" || path.startsWith("/api/projects"))
    return path;
  const project = new URLSearchParams(window.location?.search).get("project");
  if (!project) return path;
  return `${path}${path.includes("?") ? "&" : "?"}project=${encodeURIComponent(project)}`;
}

export async function chatRequest<T>(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(scopedPath(path), {
      method,
      headers: {
        ...(method === "GET" ? {} : { [csrfHeader]: "1" }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? null : JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      ok: false,
      status: 0,
      code: "network_error",
      message: null,
      state: null,
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (response.ok)
    return { ok: true, status: response.status, data: parsed as T };
  const error =
    parsed && typeof parsed === "object" && "error" in parsed
      ? (parsed as { error: Record<string, unknown> }).error
      : {};
  return {
    ok: false,
    status: response.status,
    code: typeof error.code === "string" ? error.code : "unavailable",
    message: typeof error.message === "string" ? error.message : null,
    state: typeof error.state === "string" ? error.state : null,
    ...(Array.isArray(error.problems) ? { problems: error.problems } : {}),
  };
}

export const unregisteredText =
  "This workspace is not registered. Run pnpm local:setup. Your messages are kept.";

/** Refusals of a turn's documents. The server's message says what to do. */
const contextRefusals = new Set([
  "constraint_required",
  "constraint_unavailable",
  "constraints_too_large",
  "document_unavailable",
  "research_off",
  "research_from_signal",
]);

/** What the owner should know when a request fails. */
export function requestErrorText(result: {
  status: number;
  code: string;
  message?: string | null;
}) {
  if (result.code === "network_error")
    return "Could not reach FounderOS. Check that the web server is running.";
  if (result.status === 401)
    return "Your session ended. Sign in again in another tab, then try again here.";
  if (result.status === 404) return "This item no longer exists.";
  if (result.code === "workspace_unavailable")
    return "The workspace folder is unavailable. Check Settings → Workspace setup.";
  if (result.code === "workspace_unregistered") return unregisteredText;
  if (result.code === "history_too_large")
    return "The selected earlier messages are too large to send (at most 50 messages and 64 KiB). Select fewer; your draft is kept.";
  if (result.code === "live_run_active")
    return (
      result.message ??
      "A reply from a live provider is in progress. Wait for it to finish or stop it, then create the project. Stopping needs the background worker to be running."
    );
  if (contextRefusals.has(result.code) && result.message) return result.message;
  if (result.code === "scope_conflict")
    return "This conversation's project could not be verified, so it takes no new messages. Start a new chat.";
  return "FounderOS could not complete the request. Try again.";
}
