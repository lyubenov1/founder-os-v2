import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

test.use({ fixtureProvider: true });

type Slot = { origin: string; issueOwnerCode: () => Promise<string> };

async function signIn(page: Page, slot: Slot) {
  await page.goto(`${slot.origin}/onboarding`);
  const input = page.getByLabel("One-time code");
  const { tracing } = page.context();
  // Keep the one-time code out of the trace.
  await tracing.stopChunk();
  try {
    await input.fill(await slot.issueOwnerCode());
  } finally {
    await tracing.startChunk();
  }
  await input.press("Enter");
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
}

/** Calls the API as the signed-in page does; `page` keeps its own state. */
async function api<T>(page: Page, method: string, path: string, body?: object) {
  const result = await page.evaluate(
    async ([method, path, body]) => {
      const response = await fetch(path, {
        method,
        headers: {
          "X-FounderOS-Request": "1",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      return { ok: response.ok, text: await response.text() };
    },
    [method, path, body ? JSON.stringify(body) : ""] as const,
  );
  expect(result.ok, `${method} ${path}: ${result.text}`).toBe(true);
  return JSON.parse(result.text) as T;
}

type Document = { id: string; revision: string };

async function chatProject(page: Page, slot: Slot) {
  await signIn(page, slot);
  const { projects } = await api<{ projects: { id: string }[] }>(
    page,
    "GET",
    "/api/projects",
  );
  const project = projects[0]!.id;
  return {
    url: `${slot.origin}/chat?project=${project}`,
    add: async (name: string) =>
      (
        await api<{ document: Document }>(
          page,
          "POST",
          `/api/documents?project=${project}`,
          {
            scope: "project",
            path: `knowledge/${name}.md`,
            content: `# ${name}\n`,
          },
        )
      ).document,
    mark: (document: Document, role: string) =>
      api(page, "POST", `/api/context?project=${project}`, {
        documentId: document.id,
        role,
      }),
    exclude: (document: Document) =>
      api(
        page,
        "POST",
        `/api/documents/${document.id}/exclude?project=${project}`,
        { expectedRevision: document.revision },
      ),
  };
}

/** Presses Send and returns the context choice the page sent. */
async function send(page: Page) {
  const request = page.waitForRequest(
    (r) => r.url().includes("/turns") && r.method() === "POST",
  );
  await page.getByRole("button", { name: "Send" }).click();
  const { context } = (await request).postDataJSON() as {
    context: { add: string[]; leaveOut: string[] };
  };
  return context;
}

test("owner marks a constraint and sees the context a run used", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await signIn(page, slot);

  await page.goto(`${slot.origin}/documents`);
  await page.getByLabel("New file").fill("knowledge/rules.md");
  await page.getByRole("button", { name: "Start" }).click();
  await page
    .getByRole("textbox", { name: "Markdown text" })
    .fill("# Rules\n\nStay small.\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const panel = page.getByRole("region", { name: "Chat context" });
  await panel.getByRole("combobox").selectOption("constraint");
  await expect(panel.getByText("Context settings saved.")).toBeVisible();

  await page.goto(`${slot.origin}/chat`);
  await page.getByText("Context: 1 document").click();
  await expect(page.getByRole("checkbox", { name: /rules/ })).toBeDisabled();
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText("Context used").click();
  await expect(page.getByText("constraint · revision 1")).toBeVisible();
  await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.getByRole("link", { name: "rules" }).click();
  await expect(page.getByRole("region", { name: "Revision 1" })).toContainText(
    "Stay small.",
  );
});

test("a failed first send keeps the chosen context", async ({ page, slot }) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  const extra = await project.add("extra");
  await project.mark(prefs, "preference");
  await page.goto(project.url);
  await page.getByText(/^Context: 1 document,/).click();
  await page.getByRole("checkbox", { name: /prefs/ }).uncheck();
  await page.getByRole("checkbox", { name: /extra/ }).check();
  await page.route("**/turns*", (route) => route.abort(), { times: 1 });
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("fixture:stream");

  let load = () => {};
  const held = new Promise<void>((resolve) => (load = resolve));
  await page.route("**/api/conversations/*", async (route) => {
    await held;
    await route.continue();
  });

  const choice = { add: [extra.id], leaveOut: [prefs.id] };
  expect(await send(page)).toEqual(choice);
  await page.waitForURL(/\/chat\/[0-9a-f-]{36}/);
  await expect(message).toHaveValue("fixture:stream");
  // Nothing can be sent before the new conversation has loaded.
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
  load();
  await expect(page.getByRole("checkbox", { name: /prefs/ })).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: /extra/ })).toBeChecked();

  expect(await send(page)).toEqual(choice);
  await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();
  // The choice was for that turn only.
  await expect(page.getByRole("checkbox", { name: /prefs/ })).toBeChecked();
});

test("a turn refused for its constraints says why", async ({ page, slot }) => {
  const project = await chatProject(page, slot);
  const rules = await project.add("rules");
  await project.mark(rules, "constraint");
  await project.exclude(rules);
  await page.goto(project.url);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");
  await send(page);
  await expect(
    page.getByText(
      "A constraint document is not available, so no turn can start. Restore it or unmark it on the Documents page.",
    ),
  ).toBeVisible();
});

test("a context choice that no longer applies is dropped with a note", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  const extra = await project.add("extra");
  await project.mark(prefs, "preference");
  await page.goto(project.url);
  await page.getByText(/^Context: 1 document,/).click();
  const leftOut = page.getByRole("checkbox", { name: /prefs/ });
  const added = page.getByRole("checkbox", { name: /extra/ });
  await leftOut.uncheck();
  await added.check();
  // Both change elsewhere while this page is open.
  await project.mark(prefs, "constraint");
  await project.exclude(extra);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");

  // While the settings cannot be read, the server decides.
  await page.route("**/api/context*", (route) => route.abort(), { times: 1 });
  expect(await send(page)).toEqual({ add: [extra.id], leaveOut: [prefs.id] });
  await expect(
    page.getByText("A constraint cannot be left out of a turn."),
  ).toBeVisible();
  const note = page.getByRole("alert").filter({ hasText: "prefs" });
  await expect(note).toContainText(
    '"prefs", which you left out, is now a constraint and will be included when you send.',
  );
  await expect(note).toContainText(
    '"extra", which you added, is no longer available and will not be included.',
  );
  await expect(leftOut).toBeChecked();
  await expect(added).toHaveCount(0);
  // Nothing is sent until the owner sends again.
  await expect(page.getByRole("button", { name: "Run again" })).toHaveCount(0);

  expect(await send(page)).toEqual({ add: [], leaveOut: [] });
  await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();
  await expect(note).toHaveCount(0);
});

/** Sends a first message in a new chat and waits for its run to end. */
async function converse(page: Page, url: string, text: string) {
  await page.goto(url);
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await send(page);
  await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();
}

const conversation = (page: Page, name: RegExp) =>
  page
    .getByRole("navigation", { name: "Conversations" })
    .getByRole("link", { name });

test("a left-out document stays left out with its draft", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  await project.mark(prefs, "preference");
  await converse(page, project.url, "fixture:stream first");
  await page.getByRole("button", { name: "New conversation" }).click();
  const message = page.getByRole("textbox", { name: "Message" });
  const row = page.getByRole("checkbox", { name: /prefs/ });
  await message.fill("fixture:stream second");
  await page.getByText(/^Context: 1 document,/).click();
  await row.uncheck();

  // Another conversation has its own choice.
  await conversation(page, /first/).click();
  await expect(message).toHaveValue("");
  await expect(row).toBeChecked();
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(message).toHaveValue("fixture:stream second");
  await expect(row).not.toBeChecked();

  await page.reload();
  await expect(message).toHaveValue("fixture:stream second");
  await expect(page.getByText(/^Context: 0 documents,/)).toBeVisible();

  // A stored choice is checked against the settings of now.
  await project.mark(prefs, "constraint");
  await page.reload();
  const note = page.getByRole("alert").filter({ hasText: "prefs" });
  await expect(note).toContainText("is now a constraint");
  await project.mark(prefs, "preference");
  await page.reload();
  await expect(page.getByText(/^Context: 0 documents,/)).toBeVisible();
  await expect(note).toHaveCount(0);
  expect(await send(page)).toEqual({ add: [], leaveOut: [prefs.id] });
});

test("the constraint note goes away when it stops being true", async ({
  page,
  slot,
}) => {
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  await project.mark(prefs, "preference");
  await page.goto(project.url);
  const summary = page.getByText(/^Context: \d documents?,/);
  const row = page.getByRole("checkbox", { name: /prefs/ });
  // By keyboard: closing reads the settings again, and a note that appears
  // moves the page under a second click.
  const reopen = async () => {
    await summary.press("Enter");
    await expect(row).toBeHidden();
    await summary.press("Enter");
    await expect(row).toBeVisible();
  };
  await summary.click();
  await row.uncheck();
  await project.mark(prefs, "constraint");
  await reopen();
  const note = page.getByRole("alert").filter({ hasText: "prefs" });
  await expect(note).toContainText("is now a constraint");
  await expect(row).toBeChecked();

  await project.mark(prefs, "preference");
  await reopen();
  await expect(row).toBeEnabled();
  // Left out again, as the owner chose.
  await row.uncheck();
  await expect(note).toHaveCount(0);
  await expect(page.getByText(/^Context: 0 documents,/)).toBeVisible();
});

for (const succeeds of [true, false]) {
  test(`a send that ${succeeds ? "finishes" : "fails"} elsewhere leaves the open conversation alone`, async ({
    page,
    slot,
  }) => {
    await slot.startWorker();
    const project = await chatProject(page, slot);
    const prefs = await project.add("prefs");
    await project.mark(prefs, "preference");
    await converse(page, project.url, "fixture:stream first");
    await converse(page, project.url, "fixture:stream other");
    const message = page.getByRole("textbox", { name: "Message" });
    const row = page.getByRole("checkbox", { name: /prefs/ });
    const title = page.getByRole("heading", { level: 1 });

    // Once from an existing conversation, once from a new one.
    for (const from of ["first", "new"]) {
      if (from === "first") {
        await conversation(page, /first/).click();
        await expect(title).toHaveText(/first/);
        await expect(
          page.getByRole("button", { name: "Run again" }),
        ).toBeVisible();
      } else
        await page.getByRole("button", { name: "New conversation" }).click();
      const end = succeeds ? "continue" : "abort";
      const release = await hold(page, "**/turns*", "POST", end);
      await message.fill(`fixture:stream from ${from}`);
      await send(page);
      await conversation(page, /other/).click();
      await expect(title).toHaveText(/other/);
      await message.fill("fixture:stream mine");
      if (!(await row.isVisible()))
        await page.getByText(/^Context: \d documents?,/).click();
      await row.uncheck();
      release();
      await expect(
        page.getByRole("button", { name: "Send", exact: true }),
      ).toBeEnabled();
      if (!succeeds)
        await expect(
          page.getByText(/^Your message in another conversation was not sent/),
        ).toBeVisible();
      await expect(title).toHaveText(/other/);
      await expect(message).toHaveValue("fixture:stream mine");
      await expect(row).not.toBeChecked();
      await expect(
        page.getByRole("log").getByText(`fixture:stream from ${from}`),
      ).toHaveCount(0);
    }
    if (!succeeds) {
      await conversation(page, /from new/).click();
      await expect(message).toHaveValue("fixture:stream from new");
      await conversation(page, /other/).click();
      await expect(title).toHaveText(/other/);
    }
    expect((await send(page)).leaveOut).toEqual([prefs.id]);
  });
}

const settingsChanged =
  "The context settings changed, so nothing was sent. Check the context, then send again.";

test("Send checks a choice against the settings of now", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  await project.mark(prefs, "preference");
  await page.goto(project.url);
  const turns: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/turns") && request.method() === "POST")
      turns.push((request.postDataJSON() as { context: unknown }).context);
  });
  const row = page.getByRole("checkbox", { name: /prefs/ });
  const button = page.getByRole("button", { name: /^Send/ });
  const note = page.getByRole("alert").filter({ hasText: "prefs" });
  await page.getByText(/^Context: 1 document,/).click();
  await row.uncheck();
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");

  await project.mark(prefs, "constraint");
  await button.click();
  await expect(page.getByText(settingsChanged)).toBeVisible();
  await expect(note).toContainText("is now a constraint");
  await expect(row).toBeChecked();

  // The owner does what the note says, in another tab.
  await project.mark(prefs, "preference");
  await button.click();
  await expect(note).toHaveCount(0);
  await expect(row).not.toBeChecked();
  await expect(page.getByText(settingsChanged)).toBeVisible();
  expect(turns).toEqual([]);

  // Nothing changed since: one press sends, and only once.
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route(
    "**/api/context*",
    async (route) => {
      await held;
      await route.continue();
    },
    { times: 1 },
  );
  await button.dblclick();
  await expect(button).toBeDisabled();
  answer();
  await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();
  expect(turns).toEqual([{ add: [], leaveOut: [prefs.id] }]);
});

for (const succeeds of [true, false]) {
  test(`a new message written while the first ${succeeds ? "is sent" : "fails"} is kept`, async ({
    page,
    slot,
  }) => {
    await slot.startWorker();
    const project = await chatProject(page, slot);
    const prefs = await project.add("prefs");
    await project.mark(prefs, "preference");
    await converse(page, project.url, "fixture:stream first");
    const fresh = page.getByRole("button", { name: "New conversation" });
    const message = page.getByRole("textbox", { name: "Message" });
    const row = page.getByRole("checkbox", { name: /prefs/ });
    const title = page.getByRole("heading", { level: 1 });
    await fresh.click();
    await message.fill("fixture:stream one");
    await page.getByText(/^Context: 1 document,/).click();
    // The two messages have opposite choices.
    await row.setChecked(succeeds);
    const end = succeeds ? "continue" : "abort";
    const release = await hold(page, "**/turns*", "POST", end);
    await send(page);
    await conversation(page, /first/).click();
    await expect(title).toHaveText(/first/);
    await fresh.click();
    await message.fill("fixture:stream two");
    await row.setChecked(!succeeds);
    release();

    await expect(
      page.getByText(
        succeeds
          ? /^Your earlier message was sent/
          : /^Your message in another conversation was not sent/,
      ),
    ).toBeVisible();
    await expect(title).toHaveText("New conversation");
    await expect(message).toHaveValue("fixture:stream two");
    await expect(row).toBeChecked({ checked: !succeeds });
    if (!succeeds) {
      await conversation(page, /one/).click();
      await expect(message).toHaveValue("fixture:stream one");
      await expect(row).not.toBeChecked();
    }
    expect((await send(page)).leaveOut).toEqual([prefs.id]);
  });
}

test("a stored choice that cannot be read is reset and says so", async ({
  page,
  slot,
}) => {
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  await project.mark(prefs, "preference");
  await page.goto(project.url);
  await page.getByRole("textbox", { name: "Message" }).fill("Draft");
  const reset = page
    .getByRole("alert")
    .filter({ hasText: "could not be read and was reset" });
  for (const stored of [
    "{bad",
    "null",
    "{}",
    '{"add":["gone"],"leaveOut":[],"titles":{}}',
  ]) {
    await page.evaluate((value) => {
      const draft = Object.keys(sessionStorage).find((key) =>
        /^founderos\.chat\.draft\..*\.new\.main$/.test(key),
      )!;
      sessionStorage.setItem(`${draft}.context`, value);
    }, stored);
    await page.reload();
    await expect(reset).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(
      "Draft",
    );
  }
  // A new choice replaces the unreadable one.
  await page.getByText(/^Context: 1 document,/).click();
  await page.getByRole("checkbox", { name: /prefs/ }).uncheck();
  await expect(reset).toHaveCount(0);
});

/** Holds the next matching request until the returned function is called. */
async function hold(
  page: Page,
  url: string,
  method: string,
  end: "continue" | "abort",
) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let used = false;
  await page.route(url, async (route) => {
    if (used || route.request().method() !== method) return route.fallback();
    used = true;
    await held;
    await route[end]();
  });
  return release;
}

test("the choice cannot change while Send reads the settings", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  await project.add("extra");
  await project.mark(prefs, "preference");
  await page.goto(project.url);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");
  await page.getByText(/^Context: 1 document,/).click();
  await page.getByRole("checkbox", { name: /extra/ }).check();
  const release = await hold(page, "**/api/context*", "GET", "continue");
  const sent = page.waitForRequest(
    (r) => r.url().includes("/turns") && r.method() === "POST",
  );
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("checkbox", { name: /prefs/ })).toBeDisabled();
  release();
  await sent;
  await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /prefs/ })).toBeEnabled();
});

test("the choice cannot change while the first message creates its conversation", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  await project.mark(prefs, "preference");
  await page.goto(project.url);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");
  await page.getByText(/^Context: 1 document,/).click();
  const row = page.getByRole("checkbox", { name: /prefs/ });
  await expect(row).toBeEnabled();
  // A refused creation gives the choice back.
  const refuse = await hold(page, "**/api/conversations*", "POST", "abort");
  const button = page.getByRole("button", { name: /^Send/ });
  await button.click();
  await expect(button).toBeDisabled();
  await expect(row).toBeDisabled();
  refuse();
  await expect(row).toBeEnabled();
  await row.uncheck();
  await row.check();

  const creating = page.waitForRequest(
    (r) => r.method() === "POST" && r.url().includes("/api/conversations"),
  );
  const release = await hold(page, "**/api/conversations*", "POST", "continue");
  const sent = page.waitForRequest(
    (r) => r.url().includes("/turns") && r.method() === "POST",
  );
  await button.click();
  await creating;
  await expect(row).toBeDisabled();
  release();
  expect(((await sent).postDataJSON() as { context: unknown }).context).toEqual(
    { add: [], leaveOut: [] },
  );
  await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /prefs/ })).toBeEnabled();
});

test("a document added for one turn does not go with the next message", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  const extra = await project.add("extra");
  await project.mark(prefs, "preference");
  await converse(page, project.url, "fixture:stream first");
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("fixture:stream one");
  if (!(await page.getByRole("checkbox", { name: /extra/ }).isVisible()))
    await page.getByText(/^Context: 1 document,/).click();
  await page.getByRole("checkbox", { name: /extra/ }).check();
  await page.getByRole("checkbox", { name: /prefs/ }).uncheck();
  const release = await hold(page, "**/turns*", "POST", "continue");
  expect(await send(page)).toEqual({ add: [extra.id], leaveOut: [prefs.id] });
  await message.fill("fixture:stream two");
  release();
  await expect(page.getByRole("button", { name: "Run again" })).toHaveCount(2);
  await expect(message).toHaveValue("fixture:stream two");
  // What was left out stays out.
  expect(await send(page)).toEqual({ add: [], leaveOut: [prefs.id] });
});

test("a message is said to be kept only where it is", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  await converse(page, project.url, "fixture:stream first");
  const fresh = page.getByRole("button", { name: "New conversation" });
  const message = page.getByRole("textbox", { name: "Message" });
  const title = page.getByRole("heading", { level: 1 });
  for (const replaced of [false, true]) {
    await fresh.click();
    await message.fill("fixture:stream one");
    const release = await hold(page, "**/api/conversations*", "POST", "abort");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    if (replaced) await message.fill("fixture:stream two");
    await conversation(page, /first/).click();
    await expect(title).toHaveText(/first/);
    release();
    await expect(
      page.getByText(
        replaced
          ? /^Your message in another conversation was not sent, and its text was replaced\./
          : /^Your message in another conversation was not sent and is kept there\./,
      ),
    ).toBeVisible();
    await fresh.click();
    await expect(message).toHaveValue(
      replaced ? "fixture:stream two" : "fixture:stream one",
    );
  }
});

test("a choice changed while a first send fails stays with the message", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  await project.mark(prefs, "preference");
  await converse(page, project.url, "fixture:stream first");
  await page.getByRole("button", { name: "New conversation" }).click();
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("fixture:stream one");
  const release = await hold(page, "**/turns*", "POST", "abort");
  expect(await send(page)).toEqual({ add: [], leaveOut: [] });
  if (!(await page.getByRole("checkbox", { name: /prefs/ }).isVisible()))
    await page.getByText(/^Context: 1 document,/).click();
  await page.getByRole("checkbox", { name: /prefs/ }).uncheck();
  await conversation(page, /first/).click();
  release();
  await conversation(page, /one/).click();
  await expect(message).toHaveValue("fixture:stream one");
  expect((await send(page)).leaveOut).toEqual([prefs.id]);
});

test("added and copied starter files go with the next turn as preferences", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await page.goto(`${slot.origin}/onboarding`);
  const input = page.getByLabel("One-time code");
  const { tracing } = page.context();
  // Keep the one-time code out of the trace.
  await tracing.stopChunk();
  try {
    await input.fill(await slot.issueOwnerCode());
  } finally {
    await tracing.startChunk();
  }
  await input.press("Enter");
  const starter = page.getByRole("region", { name: "Starter preferences" });
  await expect(starter).toContainText("go with each chat turn");
  await starter
    .getByRole("textbox", { name: "brain/strategy.md", exact: true })
    .fill("# Plan\n\nStay small.\n");
  await starter
    .getByRole("textbox", { name: "brain/configuration.md", exact: true })
    .fill("# Manner\n\nBe brief.\n");
  await starter.getByRole("button", { name: "Add preferences" }).click();
  await expect(starter.getByText("Saved your preferences.")).toBeVisible();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();

  const panel = page.getByRole("region", { name: "Chat context" });
  await page.goto(`${slot.origin}/documents`);
  await expect(panel.getByRole("combobox", { name: /^strategy/ })).toHaveValue(
    "preference",
  );
  await page.goto(`${slot.origin}/chat`);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText("Context used").click();
  const used = page.getByText(/^strategy · preference · revision 1/);
  await expect(used).toBeVisible();

  const second = crypto.randomUUID();
  await api(page, "POST", "/api/projects", { id: second, name: "Second" });
  await page.goto(`${slot.origin}/documents?project=${second}`);
  await expect(page.getByRole("main")).toContainText(
    "go with each chat turn of this project",
  );
  await page
    .getByRole("button", { name: "Copy preferences from the initial project" })
    .click();
  await expect(
    page.getByText("Copied preferences where this project had none."),
  ).toBeVisible();
  // A repeated copy creates nothing and does not claim to have copied.
  await page
    .getByRole("button", { name: "Copy preferences from the initial project" })
    .click();
  await expect(
    page.getByText(
      "Nothing new was created. The list shows which files exist and whether they go with chat turns.",
    ),
  ).toBeVisible();
  await expect(
    page.getByText("Copied preferences where this project had none."),
  ).toBeHidden();
  await expect(panel.getByRole("combobox", { name: /^strategy/ })).toHaveValue(
    "preference",
  );
  await page.goto(`${slot.origin}/chat?project=${second}`);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByText("Context used").click();
  await expect(used).toBeVisible();
});

test("the composer forecasts a new session, and the document list filters", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  const project = await chatProject(page, slot);
  const prefs = await project.add("prefs");
  await project.add("alpha-notes");
  const beta = await project.add("beta-notes");
  await project.add("gamma-notes");
  await project.mark(prefs, "preference");
  const notice = page.getByText(/will likely start a new .+ session, because/);
  // No notice in a new chat.
  await page.goto(project.url);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");
  await expect(page.getByText(/^Context: 1 document,/)).toBeVisible();
  await expect(notice).toHaveCount(0);
  await send(page);
  await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();

  // The session continues: no notice. Leaving out a marked document ends it.
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");
  await page.getByText(/^Context: 1 document,/).click();
  await expect(notice).toHaveCount(0);
  await page.getByRole("checkbox", { name: /prefs/ }).uncheck();
  await expect(notice).toContainText("the marked documents changed");
  await expect(notice).toContainText(
    "It will not include the earlier messages unless you select them.",
  );

  // A failed forecast shows nothing, not the earlier answer for the same
  // selection, and never holds up sending.
  await page.route("**/turns*", (route) =>
    route.request().method() === "GET" ? route.abort() : route.fallback(),
  );
  await page.getByRole("checkbox", { name: /prefs/ }).check();
  await expect(notice).toHaveCount(0);
  const failed = page.waitForEvent("requestfailed", (request) =>
    request.url().includes("leaveOut="),
  );
  await page.getByRole("checkbox", { name: /prefs/ }).uncheck();
  await failed;
  await expect(notice).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
  await page.unroute("**/turns*");
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      response.url().includes("/turns?"),
  );
  await page.getByRole("checkbox", { name: /prefs/ }).check();
  expect((await answered).ok()).toBe(true);
  await expect(notice).toHaveCount(0);

  // The filter hides only documents that are not ticked.
  await page.getByRole("checkbox", { name: /beta-notes/ }).check();
  const filter = page.getByRole("searchbox", {
    name: "Filter documents by title",
  });
  await filter.focus();
  await page.keyboard.type("alpha");
  await expect(
    page.getByRole("checkbox", { name: /alpha-notes/ }),
  ).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /gamma-notes/ })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("checkbox", { name: /beta-notes/ }),
  ).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /prefs/ })).toBeChecked();
  await expect(
    page.getByRole("status").filter({ hasText: "2 of 3" }),
  ).toHaveText("2 of 3 other documents shown; ticked ones stay shown.");
  await expect(page.getByText(/^Context: 2 documents,/)).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await filter.fill("");
  await expect(
    page.getByRole("checkbox", { name: /gamma-notes/ }),
  ).toBeVisible();
  expect(await send(page)).toEqual({ add: [beta.id], leaveOut: [] });
});
