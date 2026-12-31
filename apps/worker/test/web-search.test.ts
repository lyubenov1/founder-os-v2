import { expect, it, vi } from "vitest";
import {
  MAX_SEARCH_INPUT_CHARS,
  SEARCH_ENDPOINT,
  searchWeb,
  type SearchRequest,
} from "../src/research/web-search.js";

type Event = Record<string, unknown>;
const encoder = new TextEncoder();
const frame = (event: Event) =>
  `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;

/** A stream of these events, in the given pieces; stays open if `open`. */
function stream(events: Event[], open = false, size = 7) {
  const bytes = encoder.encode(events.map(frame).join(""));
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += size)
        controller.enqueue(bytes.slice(i, i + size));
      if (!open) controller.close();
    },
  });
}

/** Answers once, and ends an open stream when the request is aborted. */
const answer = (body: ReadableStream<Uint8Array> | string, status = 200) =>
  vi.fn<typeof fetch>((_url, init) => {
    if (typeof body === "string")
      return Promise.resolve(new Response(body, { status }));
    const { readable, writable } = new TransformStream<Uint8Array>();
    void body
      .pipeTo(writable, { signal: init?.signal ?? undefined })
      .catch(() => undefined);
    return Promise.resolve(new Response(readable, { status }));
  });

const run = (fake: typeof fetch, more: Partial<SearchRequest> = {}) =>
  searchWeb({
    accessToken: "synthetic-token",
    model: "model",
    instructions: "Instructions.",
    input: "Plan.",
    limits: { maxActions: 5, maxDurationMs: 5_000 },
    signal: new AbortController().signal,
    fetch: fake,
    ...more,
  });

const search = (id: string, action?: Event): Event => ({
  type: action ? "response.output_item.done" : "response.output_item.added",
  item: { type: "web_search_call", id, ...(action ? { action } : {}) },
});
const done: Event = {
  type: "response.completed",
  response: {
    usage: {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 3 },
      output_tokens: 4,
      output_tokens_details: { reasoning_tokens: 2 },
    },
  },
};

it("sends one request that holds only the plan and forbids live websites", async () => {
  const fake = answer(stream([done]));
  await run(fake);
  expect(fake).toHaveBeenCalledTimes(1);
  const [url, init] = fake.mock.calls[0]!;
  expect(url).toBe(SEARCH_ENDPOINT);
  expect(init).toMatchObject({
    method: "POST",
    redirect: "error",
    headers: {
      authorization: "Bearer synthetic-token",
      "content-type": "application/json",
    },
  });
  expect(JSON.parse(init!.body as string)).toEqual({
    model: "model",
    instructions: "Instructions.",
    input: [{ role: "user", content: "Plan." }],
    tools: [{ type: "web_search", external_web_access: false }],
    include: ["web_search_call.action.sources"],
    store: false,
    stream: true,
  });
});

it("keeps queries, sources, opened pages and citations in order", async () => {
  const seen: string[] = [];
  const result = await run(
    answer(
      stream([
        search("a"),
        search("a", {
          type: "search",
          queries: ["prices – 2026"],
          sources: [{ type: "url", url: "https://one.example/" }],
        }),
        search("b"),
        search("b", { type: "open_page", url: "https://one.example/" }),
        { type: "response.output_text.delta", delta: "First. " },
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            content: [
              { type: "output_text", text: "First. ", annotations: [] },
            ],
          },
        },
        { type: "response.output_text.delta", delta: "Costs 5 €." },
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "Costs 5 €.",
                annotations: [
                  {
                    type: "url_citation",
                    url: "https://one.example/",
                    title: "One",
                    start_index: 0,
                    end_index: 5,
                  },
                ],
              },
            ],
          },
        },
        done,
      ]),
    ),
    { onAction: (action) => seen.push(action.type) },
  );
  expect(result).toMatchObject({
    status: "completed",
    stop: null,
    text: "First. Costs 5 €.",
    started: 2,
    tokens: { input: 10, cached: 3, output: 4, reasoning: 2 },
    actions: [
      {
        type: "search",
        queries: ["prices – 2026"],
        sources: ["https://one.example/"],
      },
      { type: "open_page", url: "https://one.example/" },
    ],
  });
  expect(seen).toEqual(["search", "open_page"]);
  const [citation] = result.citations;
  expect(result.text.slice(citation!.start, citation!.end)).toBe("Costs");
});

it("stops at the search limit and keeps what was found", async () => {
  const result = await run(
    answer(
      stream(
        [
          { type: "response.output_text.delta", delta: "Found." },
          search("a", { type: "search", queries: ["one"] }),
          search("b", { type: "search", queries: ["two"] }),
        ],
        true,
      ),
    ),
    { limits: { maxActions: 1, maxDurationMs: 5_000 } },
  );
  expect(result).toMatchObject({
    status: "stopped",
    stop: "search_limit",
    text: "Found.",
    started: 2,
  });
  expect(result.actions).toHaveLength(2);
});

it("tells a time limit, a cancel and a lost connection apart", async () => {
  const partial = [{ type: "response.output_text.delta", delta: "Part" }];
  expect(
    await run(answer(stream(partial, true)), {
      limits: { maxActions: 5, maxDurationMs: 50 },
    }),
  ).toMatchObject({ stop: "time_limit", text: "Part" });
  const cancel = new AbortController();
  expect(
    await run(answer(stream(partial, true)), {
      signal: cancel.signal,
      onText: () => cancel.abort(),
    }),
  ).toMatchObject({ stop: "cancelled", text: "Part" });
  const lost = answer(stream(partial));
  expect(await run(lost)).toMatchObject({
    status: "stopped",
    stop: "connection_lost",
    text: "Part",
  });
  expect(lost).toHaveBeenCalledTimes(1);
});

it.each([
  ["subscription_sharing_usage_limit_exceeded", 429, "usage_limit"],
  ["subscription_sharing_usage_unavailable", 503, "usage_limit"],
  ["subscription_sharing_unsupported_capability", 400, "refused"],
])("reports %s without a second request", async (code, status, stop) => {
  const error = { code, message: "private detail" };
  const before = answer(JSON.stringify({ error }), status);
  const result = await run(before);
  expect(result).toMatchObject({ stop, code, httpStatus: status });
  expect(JSON.stringify(result)).not.toContain("private detail");
  expect(before).toHaveBeenCalledTimes(1);
  // The same error can arrive once the stream has begun.
  expect(
    await run(
      answer(stream([{ type: "response.failed", response: { error } }])),
    ),
  ).toMatchObject({ stop, code });
});

it("refuses an oversized input before anything is sent", async () => {
  const fake = answer(stream([done]));
  expect(
    await run(fake, { input: "x".repeat(MAX_SEARCH_INPUT_CHARS) }),
  ).toMatchObject({
    stop: "refused",
    code: "input_too_large",
    httpStatus: null,
  });
  expect(fake).not.toHaveBeenCalled();
});

it("replaces what a database cannot store, without moving citations", async () => {
  const result = await run(
    answer(
      stream([
        { type: "response.output_text.delta", delta: "a\0b\uD83D c" },
        done,
      ]),
    ),
  );
  expect(result.text).toBe("a\uFFFDb\uFFFD c");
});
