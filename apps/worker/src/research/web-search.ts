/*
 * One request to the provider's own web search on the ChatGPT plan.
 *
 * Search queries can reach search partners of the provider, and pages can try
 * to steer the model. So the request holds only what the caller passes: no
 * documents, files, tools of the app or session. It is sent once, to one fixed
 * address, and never repeated. The provider answers from its index; it is told
 * not to open live websites.
 */

export const SEARCH_ENDPOINT = "https://api.openai.com/v1/responses";
/** Most text one request may carry. */
export const MAX_SEARCH_INPUT_CHARS = 192 * 1024;
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_EVENT_CHARS = 8 * 1024 * 1024;

export type SearchAction =
  | { type: "search"; queries: string[]; sources: string[] }
  | { type: "open_page"; url: string | null }
  | { type: "find_in_page"; url: string | null; pattern: string | null }
  | { type: "other" };

export type SearchCitation = {
  url: string;
  title: string;
  /** Where the cited passage stands in the text, in UTF-16 units. */
  start: number;
  end: number;
};

export type SearchStop =
  | "cancelled"
  | "time_limit"
  | "search_limit"
  /** The plan's usage limit, or usage that could not be checked. */
  | "usage_limit"
  | "refused"
  /** The connection ended without a result; what the provider did is unknown. */
  | "connection_lost"
  | "incomplete";

export type SearchResult = {
  status: "completed" | "stopped";
  stop: SearchStop | null;
  /** The provider's error code, if it has the shape of a code. */
  code: string | null;
  httpStatus: number | null;
  /** What was written until the end; also kept when the search was stopped. */
  text: string;
  citations: SearchCitation[];
  actions: SearchAction[];
  /** Searches, opened pages and finds that were started. */
  started: number;
  tokens: {
    input: number;
    cached: number;
    output: number;
    reasoning: number;
  } | null;
  durationMs: number;
};

export type SearchRequest = {
  accessToken: string;
  model: string;
  instructions: string;
  input: string;
  limits: { maxActions: number; maxDurationMs: number };
  signal: AbortSignal;
  onAction?: (action: SearchAction) => void;
  onText?: (delta: string) => void;
  /** Only tests pass another one. */
  fetch?: typeof fetch;
};

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** Half characters and null cannot be stored; the length stays, for citations. */
const text = (value: unknown) =>
  typeof value === "string" ? value.replace(/[\p{Cs}\0]/gu, "\uFFFD") : null;
const count = (value: unknown) =>
  Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;

/** The body, exactly as sent. */
export function searchRequestBody(
  request: Pick<SearchRequest, "model" | "instructions" | "input">,
) {
  return {
    model: request.model,
    instructions: request.instructions,
    input: [{ role: "user", content: request.input }],
    tools: [{ type: "web_search", external_web_access: false }],
    include: ["web_search_call.action.sources"],
    store: false,
    stream: true,
  };
}

function searchAction(value: unknown): SearchAction {
  const action = object(value);
  switch (action.type) {
    case "search": {
      const queries = list(action.queries).flatMap((one) => text(one) ?? []);
      const query = text(action.query);
      return {
        type: "search",
        queries: queries.length > 0 || !query ? queries : [query],
        sources: list(action.sources).flatMap(
          (source) => text(object(source).url) ?? [],
        ),
      };
    }
    case "open_page":
      return { type: "open_page", url: text(action.url) };
    case "find_in_page":
      return {
        type: "find_in_page",
        url: text(action.url),
        pattern: text(action.pattern),
      };
    default:
      return { type: "other" };
  }
}

/** The data of each event of a stream. Throws on a stream over its limits. */
async function* streamData(body: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    buffer += decoder.decode(chunk, { stream: true });
    if (bytes > MAX_STREAM_BYTES || buffer.length > MAX_EVENT_CHARS)
      throw new Error("search_stream_too_large");
    for (;;) {
      const end = /\r?\n\r?\n/.exec(buffer);
      if (!end) break;
      const data = buffer
        .slice(0, end.index)
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      buffer = buffer.slice(end.index + end[0].length);
      if (data && data !== "[DONE]") yield object(JSON.parse(data));
    }
  }
}

const usageCodes = new Set([
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_usage_unavailable",
]);
/** Only a short machine code is kept; messages can quote the request. */
const errorCode = (error: unknown) => {
  const code = text(object(error).code);
  return code && /^[a-z0-9_]{1,80}$/.test(code) ? code : null;
};

export async function searchWeb(request: SearchRequest): Promise<SearchResult> {
  const startedAt = Date.now();
  const result: SearchResult = {
    status: "stopped",
    stop: null,
    code: null,
    httpStatus: null,
    text: "",
    citations: [],
    actions: [],
    started: 0,
    tokens: null,
    durationMs: 0,
  };
  const end = (stop: SearchStop | null, code: string | null = null) => ({
    ...result,
    status: stop === null ? ("completed" as const) : ("stopped" as const),
    stop,
    code,
    durationMs: Date.now() - startedAt,
  });
  const failed = (error: unknown) => {
    const code = errorCode(error);
    return end(code && usageCodes.has(code) ? "usage_limit" : "refused", code);
  };
  if (
    request.instructions.length + request.input.length >
    MAX_SEARCH_INPUT_CHARS
  )
    return end("refused", "input_too_large");

  const deadline = AbortSignal.timeout(request.limits.maxDurationMs);
  const limit = new AbortController();
  const signal = AbortSignal.any([request.signal, deadline, limit.signal]);
  const begun = new Set<string>();
  try {
    const response = await (request.fetch ?? fetch)(SEARCH_ENDPOINT, {
      method: "POST",
      headers: {
        authorization: `Bearer ${request.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(searchRequestBody(request)),
      redirect: "error",
      signal,
    });
    result.httpStatus = response.status;
    if (!response.ok || !response.body) {
      const body: unknown = await response.json().catch(() => null);
      return failed(object(body).error);
    }
    for await (const event of streamData(response.body)) {
      const item = object(event.item);
      const search = item.type === "web_search_call";
      switch (event.type) {
        case "response.output_text.delta": {
          const delta = text(event.delta) ?? "";
          result.text += delta;
          request.onText?.(delta);
          break;
        }
        case "response.output_item.added":
        case "response.output_item.done": {
          if (search) {
            begun.add(text(item.id) ?? `unnamed-${String(event.output_index)}`);
            result.started = begun.size;
            if (event.type === "response.output_item.done") {
              const action = searchAction(item.action);
              result.actions.push(action);
              request.onAction?.(action);
            }
            if (begun.size > request.limits.maxActions) limit.abort();
          } else if (
            item.type === "message" &&
            event.type === "response.output_item.done"
          ) {
            const offset =
              result.text.length -
              list(item.content)
                .map((part) => text(object(part).text) ?? "")
                .join("").length;
            let before = Math.max(0, offset);
            for (const part of list(item.content).map(object)) {
              for (const annotation of list(part.annotations).map(object)) {
                const url = text(annotation.url);
                const start = count(annotation.start_index);
                const stop = count(annotation.end_index);
                if (
                  annotation.type === "url_citation" &&
                  url &&
                  start !== null &&
                  stop !== null
                )
                  result.citations.push({
                    url,
                    title: text(annotation.title) ?? url,
                    start: before + start,
                    end: before + stop,
                  });
              }
              before += (text(part.text) ?? "").length;
            }
          }
          break;
        }
        case "response.completed":
        case "response.incomplete": {
          const usage = object(object(event.response).usage);
          const input = count(usage.input_tokens);
          const output = count(usage.output_tokens);
          if (input !== null && output !== null)
            result.tokens = {
              input,
              cached:
                count(object(usage.input_tokens_details).cached_tokens) ?? 0,
              output,
              reasoning:
                count(object(usage.output_tokens_details).reasoning_tokens) ??
                0,
            };
          return end(event.type === "response.completed" ? null : "incomplete");
        }
        case "response.failed":
          return failed(object(event.response).error);
        case "error":
          return failed(event.error ?? event);
      }
      signal.throwIfAborted();
    }
    return end("connection_lost");
  } catch {
    if (request.signal.aborted) return end("cancelled");
    if (limit.signal.aborted) return end("search_limit");
    if (deadline.aborted) return end("time_limit");
    return end("connection_lost");
  }
}
