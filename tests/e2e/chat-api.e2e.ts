import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

/*
 * The chat API in a real browser with the fixture provider. The page
 * drives the API with fetch and the
 * browser's own EventSource, whose reconnect sends Last-Event-ID.
 */

test.use({ fixtureProvider: true });

type Seen = { seq: number; type: string };

async function signIn(page: Page, origin: string, code: string) {
  await page.goto(`${origin}/settings`);
  const input = page.getByLabel("One-time code");
  const { tracing } = page.context();
  // Keep the one-time code out of the trace.
  await tracing.stopChunk();
  try {
    await input.fill(code);
  } finally {
    await tracing.startChunk();
  }
  await input.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Set up your workspace" }),
  ).toBeVisible();
}

/** Calls the API from the page, as the chat UI does. Mutations send the same-origin header. */
function api(page: Page, method: string, path: string, body?: unknown) {
  return page.evaluate(
    async ({ method, path, body }) => {
      // Chat requests name the project, as the page's own requests do.
      const { projects } = (await (await fetch("/api/projects")).json()) as {
        projects: { id: string; isInitial: boolean }[];
      };
      const url = new URL(path, window.location.origin);
      url.searchParams.set(
        "project",
        projects.find((project) => project.isInitial)!.id,
      );
      path = `${url.pathname}${url.search}`;
      const response = await fetch(path, {
        method,
        headers: {
          ...(method === "GET" ? {} : { "X-FounderOS-Request": "1" }),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return {
        status: response.status,
        body: (await response.json()) as unknown,
      };
    },
    { method, path, body },
  );
}

/** Opens an EventSource that records every run event, error and the end event on `window`. */
function listen(page: Page, path: string) {
  return page.evaluate(async (path) => {
    const { projects } = (await (await fetch("/api/projects")).json()) as {
      projects: { id: string; isInitial: boolean }[];
    };
    const url = new URL(path, window.location.origin);
    url.searchParams.set(
      "project",
      projects.find((project) => project.isInitial)!.id,
    );
    path = `${url.pathname}${url.search}`;
    const state = { events: [] as Seen[], errors: 0, end: null as unknown };
    (window as unknown as { chat: typeof state }).chat = state;
    const source = new EventSource(path);
    source.addEventListener("run_event", (message) => {
      const event = JSON.parse((message as MessageEvent<string>).data) as Seen;
      state.events.push({ seq: event.seq, type: event.type });
    });
    source.addEventListener("end", (message) => {
      state.end = JSON.parse((message as MessageEvent<string>).data);
      source.close();
    });
    source.addEventListener("error", () => {
      state.errors += 1;
    });
  }, path);
}

function seen(page: Page) {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          chat: { events: Seen[]; errors: number; end: unknown };
        }
      ).chat,
  );
}

test("chat events survive a server restart and a page refresh without cancelling the run", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await signIn(page, slot.origin, await slot.issueOwnerCode());

  const created = await api(page, "POST", "/api/conversations", {
    title: "Reconnect test",
  });
  expect(created.status).toBe(201);
  const branchId = (created.body as { branch: { id: string } }).branch.id;

  await test.step("The browser's EventSource resumes after the web server restarts", async () => {
    const turn = await api(page, "POST", `/api/branches/${branchId}/turns`, {
      content: "fixture:long",
      providerId: "fixture",
    });
    expect(turn.status).toBe(202);
    const runId = (turn.body as { runId: string }).runId;
    await listen(page, `/api/runs/${runId}/events`);
    // The long script streams six events, then runs until cancelled.
    await expect
      .poll(async () => (await seen(page)).events.length, { timeout: 30_000 })
      .toBe(6);

    // A stopping server closes open streams instead of waiting for their runs.
    // EventSource reconnects to the new server with Last-Event-ID.
    const restart = Date.now();
    await slot.restartWeb();
    // Without closing its streams the server waits for the run to end and the
    // slot kills it after 12 seconds.
    expect(Date.now() - restart).toBeLessThan(8_000);
    await expect
      .poll(async () => (await seen(page)).errors, { timeout: 30_000 })
      .toBeGreaterThan(0);
    const run = await api(page, "GET", `/api/runs/${runId}`);
    expect(run.body).toMatchObject({ run: { state: "running" } });

    const cancel = await api(page, "POST", `/api/runs/${runId}/cancel`);
    expect(cancel).toEqual({
      status: 202,
      body: { status: "cancel_requested" },
    });
    await expect
      .poll(async () => (await seen(page)).end, { timeout: 30_000 })
      .toMatchObject({ state: "cancelled" });
    const result = await seen(page);
    const { lastSeq } = result.end as { lastSeq: number };
    expect(result.events.map((event) => event.seq)).toEqual(
      Array.from({ length: lastSeq }, (_, index) => index + 1),
    );
    expect(result.events.at(-1)?.type).toBe("run.interrupted");
  });

  await test.step("Refreshing the page mid-run neither cancels it nor loses events", async () => {
    const turn = await api(page, "POST", `/api/branches/${branchId}/turns`, {
      content: "fixture:stream",
      providerId: "fixture",
    });
    expect(turn.status).toBe(202);
    const runId = (turn.body as { runId: string }).runId;
    await listen(page, `/api/runs/${runId}/events`);
    await expect
      .poll(async () => (await seen(page)).events.length, { timeout: 30_000 })
      .toBeGreaterThanOrEqual(3);
    const before = (await seen(page)).events;
    await page.reload();
    const last = before.at(-1)!.seq;
    await listen(page, `/api/runs/${runId}/events?after=${last}`);
    await expect
      .poll(async () => (await seen(page)).end, { timeout: 30_000 })
      .toMatchObject({ state: "succeeded" });
    const after = (await seen(page)).events;
    expect([...before, ...after].map((event) => event.seq)).toEqual(
      Array.from(
        { length: before.length + after.length },
        (_, index) => index + 1,
      ),
    );
    const run = await api(page, "GET", `/api/runs/${runId}`);
    expect(run.body).toMatchObject({
      run: { state: "succeeded", cancelRequested: false },
    });
  });

  await test.step("The follow-up kept the branch's transcript in order", async () => {
    const view = await api(page, "GET", `/api/branches/${branchId}`);
    const messages = (
      view.body as { messages: { role: string; status: string }[] }
    ).messages;
    expect(
      messages.map((message) => `${message.role}:${message.status}`),
    ).toEqual([
      "user:completed",
      "assistant:cancelled",
      "user:completed",
      "assistant:completed",
    ]);
  });
});

test("a click before the page script is ready still leaves setup", async ({
  page,
  slot,
}) => {
  await signIn(page, slot.origin, await slot.issueOwnerCode());
  await page.route("**/_next/static/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await route.continue();
  });
  await page.goto(`${slot.origin}/onboarding`, { waitUntil: "commit" });
  const skip = page.getByRole("button", { name: "Skip for now" });
  // Until then the button says that it cannot be used.
  await expect(skip).toBeDisabled();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeDisabled();
  await skip.click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
});
