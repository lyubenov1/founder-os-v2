import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

/*
 * The chat workspace UI with the fixture provider. The page is driven
 * only through its own controls: start a conversation, stream, refresh
 * mid-stream, follow up, deny an approval, cancel a long run and branch.
 */

test.use({ fixtureProvider: true });

const streamText =
  "This reply comes from the FounderOS fixture provider. It streams one word at a time so a test can reconnect in the middle.";

async function scan(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(
    violations.map(({ id, nodes }) => ({
      id,
      targets: nodes.map(({ target }) => target),
    })),
  ).toEqual([]);
}

async function signInAndFinishSetup(page: Page, origin: string, code: string) {
  await page.goto(`${origin}/chat`);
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
  // A click before the page hydrates does nothing, so retry until it lands.
  const dashboard = page.getByRole("heading", { name: "Founder dashboard" });
  await expect(async () => {
    if (!(await dashboard.isVisible()))
      await page
        .getByRole("button", { name: "Finish setup" })
        .click({ timeout: 2_000 });
    await expect(dashboard).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

function replies(page: Page) {
  return page.getByRole("article", { name: "Assistant" });
}

async function send(page: Page, text: string) {
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(text);
  // A reply can show Completed from its event stream before the quiet branch
  // reload clears the previous run. Until that reload lands, Send stays
  // disabled and Enter is dropped, so wait until the composer accepts this
  // message before pressing it.
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled({
    timeout: 30_000,
  });
  await composer.press("Enter");
}

async function expectState(reply: Locator, state: string) {
  await expect(reply.locator(".run-state")).toHaveText(state, {
    timeout: 30_000,
  });
}

test("owner chats with the fixture provider through the chat UI", async ({
  page,
  slot,
}, info) => {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.name}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });

  await slot.startWorker();
  await signInAndFinishSetup(page, slot.origin, await slot.issueOwnerCode());

  await test.step("Open chat: providers show their real status", async () => {
    await page
      .getByRole("navigation", { name: "Workspace" })
      .getByRole("link", { name: "AI Chat" })
      .click();
    await expect(
      page.getByRole("heading", { name: "New conversation", level: 1 }),
    ).toBeVisible();
    await expect(page.getByText("No conversations yet.")).toBeVisible();
    const provider = page.getByRole("combobox", { name: "Provider" });
    await expect(provider).toHaveValue("fixture");
    // Live providers are off and Claude is deferred: neither can be chosen.
    await expect(
      provider.locator("option", { hasText: "Codex App Server · Off" }),
    ).toBeDisabled();
    await expect(
      provider.locator("option", { hasText: "Claude Code · Deferred" }),
    ).toBeDisabled();
    await expect(page.locator("main")).not.toContainText(
      /working|connected|healthy/i,
    );
    await scan(page);
  });

  await test.step("Start a conversation and refresh mid-stream without cancelling", async () => {
    await send(page, "fixture:stream");
    await expect(page).toHaveURL(
      /\/chat\/[0-9a-f-]{36}\?project=[0-9a-f-]{36}$/,
    );
    const reply = replies(page).first();
    await expect(reply).toContainText("This reply comes", { timeout: 30_000 });
    await expect(reply).not.toContainText("in the middle.");
    await page.reload();
    const after = replies(page).first();
    await expect(after).toContainText(streamText, { timeout: 30_000 });
    await expectState(after, "Completed");
    // Unknown usage is shown as unknown, never as zero.
    await expect(after).toContainText("Tokens unknown · Cost unknown");
    await expect(
      page
        .getByRole("navigation", { name: "Conversations" })
        .getByRole("link", {
          name: /fixture:stream/,
        }),
    ).toHaveAttribute("aria-current", "page");
  });

  await test.step("Follow up and deny an approval", async () => {
    await send(page, "fixture:approval");
    const reply = replies(page).nth(1);
    const prompt = reply.getByRole("region", { name: /Approval needed/ });
    await expect(prompt).toBeVisible({ timeout: 30_000 });
    await expect(prompt).toContainText("Approval needed · Command");
    await expect(prompt).toContainText("Run `ls` in the sandbox directory");
    await expect(prompt).toContainText(/in \d+ min/);
    await expectState(reply, "Waiting for your approval");
    await expect(reply.getByText("Tool activity (1)")).toBeVisible();
    await expect(reply.locator(".tool-list")).toContainText("shell");
    if (info.project.name === "desktop") await scan(page);
    await reply.screenshot({
      path: info.outputPath(`approval-${info.project.name}.png`),
    });
    // Keyboard: focus the decision and press Enter.
    const deny = prompt.getByRole("button", { name: "Deny" });
    await deny.focus();
    await page.keyboard.press("Enter");
    await expect(reply).toContainText("The command was not run.", {
      timeout: 30_000,
    });
    await expectState(reply, "Completed");
    await expect(reply).toContainText("Denied");
    await expect(prompt).toHaveCount(0);
  });

  await test.step("Cancel a long run", async () => {
    await send(page, "fixture:long");
    const reply = replies(page).nth(2);
    await expect(reply).toContainText("Working on", { timeout: 30_000 });
    await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
    await expect(page.locator("#composer-help")).toContainText(
      "Wait for the current reply to finish",
    );
    await reply.getByRole("button", { name: "Stop" }).click();
    await expectState(reply, "Cancelled");
    await expect(reply).toContainText("Working on a long task.");
    await expect(reply).toContainText("You cancelled this run.");
    await expect(reply).toContainText("The partial reply is kept.");
    await reply.screenshot({
      path: info.outputPath(`cancelled-${info.project.name}.png`),
    });
  });

  await test.step("Branch from the first reply", async () => {
    const first = replies(page).first();
    await first.getByRole("button", { name: "Branch from this reply" }).click();
    await expect(page).toHaveURL(/&branch=[0-9a-f-]{36}$/);
    await expect(page.getByText("This branch starts here.")).toBeVisible();
    await expect(replies(page)).toHaveCount(1);
    await send(page, "fixture:stream");
    const branchReply = replies(page).nth(1);
    await expectState(branchReply, "Completed");
    await expect(branchReply).toContainText(streamText);

    const branch = page.getByRole("combobox", { name: "Branch" });
    await expect(branch.locator("option")).toHaveCount(2);
    await branch.selectOption({ label: "Main thread" });
    await expect(page).toHaveURL(
      /\/chat\/[0-9a-f-]{36}\?project=[0-9a-f-]{36}$/,
    );
    await expect(replies(page)).toHaveCount(3);
    // Back returns to the branch.
    await page.goBack();
    await expect(page).toHaveURL(/&branch=/);
    await expect(replies(page)).toHaveCount(2);
  });

  await test.step("Both themes pass the accessibility scan", async () => {
    const theme = page.getByLabel("Color theme");
    await theme.selectOption("light");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await scan(page);
    await page.screenshot({
      path: info.outputPath(`chat-light-${info.project.name}.png`),
      fullPage: true,
    });
    await theme.selectOption("dark");
    await scan(page);
    await page.screenshot({
      path: info.outputPath(`chat-dark-${info.project.name}.png`),
      fullPage: true,
    });
  });

  expect(problems).toEqual([]);
});

test("Overview counts a real run while it is in progress", async ({
  page,
  slot,
}) => {
  // The active-run count comes from the runs table, not a sample.
  await signInAndFinishSetup(page, slot.origin, await slot.issueOwnerCode());
  const runs = page
    .getByRole("region", { name: "Workspace activity" })
    .locator(".activity-card")
    .filter({ hasText: "Active runs" });
  await expect(runs).toContainText("Active runs0No runs are in progress.");

  // A failed read says so instead of showing zero. Hiding the table breaks
  // only the count: sign-in and the runtime check don't read it. The worker
  // starts after the table is back.
  await slot.execute("ALTER TABLE runs RENAME TO runs_hidden_by_test");
  try {
    await page.reload();
    await expect(runs).toContainText(
      "Active runsUnavailableRuns could not be counted. Check the local database, then refresh.",
    );
    await expect(
      page.getByRole("heading", { name: "Founder dashboard" }),
    ).toBeVisible();
  } finally {
    await slot.execute("ALTER TABLE runs_hidden_by_test RENAME TO runs");
  }
  await page.reload();
  await expect(runs).toContainText("Active runs0No runs are in progress.");

  await slot.startWorker();

  await page
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("link", { name: "AI Chat" })
    .click();
  // The list is fetched by the client, so the page has hydrated once it
  // shows. A message sent before hydration is never submitted.
  await expect(page.getByText("No conversations yet.")).toBeVisible();
  await send(page, "fixture:long");
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}\?project=[0-9a-f-]{36}$/);
  const reply = replies(page).first();
  await expect(reply).toContainText("Working on", { timeout: 30_000 });
  const conversation = page.url();

  await page.goto(slot.origin);
  await expect(runs).toContainText("Active runs11 running.");

  await page.goto(conversation);
  // Wait for the client-fetched list again before pressing Stop.
  await expect(
    page
      .getByRole("navigation", { name: "Conversations" })
      .getByRole("link", { name: /fixture:long/ }),
  ).toHaveAttribute("aria-current", "page");
  await replies(page).first().getByRole("button", { name: "Stop" }).click();
  await expectState(replies(page).first(), "Cancelled");

  await page.goto(slot.origin);
  await expect(runs).toContainText("Active runs0No runs are in progress.");
});

test("chat keyboard pass and unknown conversation", async ({ page, slot }) => {
  await signInAndFinishSetup(page, slot.origin, await slot.issueOwnerCode());
  await page.goto(`${slot.origin}/chat`);
  // The list is fetched by the client, so the page has hydrated once it shows.
  await expect(page.getByText("No conversations yet.")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "New conversation" }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
  await page.keyboard.type("Hello");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("combobox", { name: "Provider" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Send" })).toBeFocused();

  // No worker runs in this test: the run stays queued and says so.
  await page.keyboard.press("Enter");
  const reply = replies(page).first();
  await expect(reply).toContainText(
    "Queued. Waiting for the background worker",
    { timeout: 30_000 },
  );
  // The draft survives a reload until it is sent; this one was sent.
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("");

  await page.goto(`${slot.origin}/chat/00000000-0000-4000-8000-000000000000`);
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "This conversation does not exist.",
  );
  await expect(
    page.getByRole("link", { name: "Start a new conversation" }),
  ).toBeVisible();
});

test("owner renames a conversation and the name stays", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await signInAndFinishSetup(page, slot.origin, await slot.issueOwnerCode());
  await page.goto(`${slot.origin}/chat`);
  await expect(page.getByText("No conversations yet.")).toBeVisible();
  await send(page, "fixture:stream");
  await expectState(replies(page).first(), "Completed");
  const heading = page.getByRole("heading", { level: 1 });
  const list = page.getByRole("navigation", { name: "Conversations" });
  const rename = page.getByRole("button", { name: "Rename" });
  const name = page.getByRole("textbox", { name: "Name" });

  // Escape cancels and focus returns to the button.
  await rename.click();
  await expect(name).toBeFocused();
  await name.fill("Discarded");
  await name.press("Escape");
  await expect(name).toBeHidden();
  await expect(rename).toBeFocused();
  await expect(heading).toHaveText("fixture:stream");

  // A failed save keeps the text and says so.
  await page.route(
    "**/api/conversations/*",
    (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({ status: 503, body: "{}" })
        : route.fallback(),
    { times: 1 },
  );
  await rename.click();
  await name.fill("Launch notes");
  await name.press("Enter");
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "The name was not saved.",
  );
  await expect(name).toHaveValue("Launch notes");

  // Enter saves; the list and the heading show the name, and an unsent
  // message stays in the composer.
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Unsent draft");
  await name.click();
  await name.press("Enter");
  await expect(name).toBeHidden();
  await expect(rename).toBeFocused();
  await expect(heading).toHaveText("Launch notes");
  await expect(list.getByRole("link", { name: /Launch notes/ })).toBeVisible();
  await expect(composer).toHaveValue("Unsent draft");
  await composer.fill("");

  // It keeps the name after another turn and on reload.
  await send(page, "fixture:stream");
  await expectState(replies(page).nth(1), "Completed");
  await page.reload();
  await expect(heading).toHaveText("Launch notes");
  await expect(list.getByRole("link", { name: /Launch notes/ })).toBeVisible();
  await expect(list).not.toContainText("fixture:stream");

  /** Holds the next save until `answer` is called with its reply. */
  async function holdSave() {
    let answer!: (status: number) => void;
    const answered = new Promise<number>((resolve) => (answer = resolve));
    await page.route(
      "**/api/conversations/*",
      async (route) => {
        if (route.request().method() !== "PUT") return route.fallback();
        const status = await answered;
        return status === 200
          ? route.continue()
          : route.fulfill({ status, body: "{}" });
      },
      { times: 1 },
    );
    return answer;
  }

  // Cancel during a held save, then a failure: the field stays closed.
  const failLate = await holdSave();
  await rename.click();
  await name.fill("Cancelled name");
  await name.press("Enter");
  await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(name).toBeHidden();
  failLate(503);
  await expect(rename).toBeFocused();
  await page.waitForTimeout(500);
  await expect(name).toBeHidden();
  await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
  await expect(heading).toHaveText("Launch notes");

  // A late answer after switching the conversation changes nothing there.
  await page.getByRole("button", { name: "New conversation" }).click();
  await send(page, "fixture:stream");
  await expectState(replies(page).first(), "Completed");
  await expect(heading).toHaveText("fixture:stream");
  const saveLate = await holdSave();
  await rename.click();
  await name.fill("Renamed late");
  await name.press("Enter");
  await list.getByRole("link", { name: /Launch notes/ }).click();
  await expect(heading).toHaveText("Launch notes");
  await composer.click();
  saveLate(200);
  await expect(list.getByRole("link", { name: /Renamed late/ })).toBeVisible();
  await expect(heading).toHaveText("Launch notes");
  await expect(name).toBeHidden();
  await expect(composer).toBeFocused();
});

test("a hostile reply renders inert and makes no outside request", async ({
  page,
  slot,
}) => {
  const outside: string[] = [];
  page.context().on("request", (request) => {
    if (new URL(request.url()).origin !== slot.origin)
      outside.push(request.url());
  });
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });

  await slot.startWorker();
  await signInAndFinishSetup(page, slot.origin, await slot.issueOwnerCode());
  await page.goto(`${slot.origin}/chat`);
  await expect(page.getByText("No conversations yet.")).toBeVisible();
  await send(page, "fixture:markdown");
  const reply = replies(page).first();
  await expectState(reply, "Completed");

  const check = async () => {
    await expect(reply.getByRole("heading", { name: "Report" })).toBeVisible();
    await expect(reply.getByRole("cell", { name: "ready" })).toBeVisible();
    await expect(
      reply.getByRole("link", { name: /Read more.*link\.invalid/ }),
    ).toHaveAttribute("rel", "noopener noreferrer");
    await expect(reply.getByRole("link", { name: /bad/ })).toHaveCount(0);
    await expect(
      reply.locator(".markdown :is(img, iframe, script, style)"),
    ).toHaveCount(0);
    await expect(reply).toContainText("<script>alert(1)</script>");
  };
  await check();
  await scan(page);
  // The stored message, without its event stream.
  await page.reload();
  await check();
  await page.waitForLoadState("networkidle");
  expect(outside).toEqual([]);
  expect(dialogs).toEqual([]);
});

test("approval prompt shows the action, and only denies one it cannot show completely", async ({
  page,
  slot,
}, info) => {
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.dismiss();
  });
  await slot.startWorker();
  await signInAndFinishSetup(page, slot.origin, await slot.issueOwnerCode());
  await page.goto(`${slot.origin}/chat`);
  await expect(page.getByText("No conversations yet.")).toBeVisible();

  await send(page, "fixture:approval-files");
  const first = replies(page).first();
  const prompt = first.getByRole("region", { name: /Approval needed/ });
  const preview = prompt.getByRole("group", { name: "Action to approve" });
  await expect(preview).toContainText("notes/file-12.md", { timeout: 30_000 });
  await expect(preview).toContainText("3 lines added, 0 removed");
  await expect(preview).toContainText("longer than shown");
  // Text only: markup in a change is never turned into elements.
  await expect(preview).toContainText("<img src=x onerror=alert(1)>");
  await expect(preview.locator("img")).toHaveCount(0);
  // Long content scrolls inside the prompt, and the page does not widen.
  expect(
    await preview.evaluate((node) => node.scrollHeight > node.clientHeight),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  for (const theme of ["light", "dark"]) {
    await page.getByLabel("Color theme").selectOption(theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await scan(page);
    await prompt.screenshot({
      path: info.outputPath(`preview-${theme}-${info.project.name}.png`),
    });
  }
  // Only the last of its files is cut, and that makes the whole change deny only.
  const cut = prompt.getByRole("button", { name: "Approve once" });
  await expect(cut).toBeDisabled();
  await expect(cut).toHaveAccessibleDescription(
    /a change is longer than shown here\. You can only deny it/,
  );
  // Keyboard: the preview scrolls, then Deny follows it.
  await preview.focus();
  await page.keyboard.press("End");
  await expect
    .poll(() => preview.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
  await page.keyboard.press("Tab");
  await expect(prompt.getByRole("button", { name: "Deny" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(first).toContainText("The action was not run.", {
    timeout: 30_000,
  });

  await send(page, "fixture:approval-no-preview");
  const second = replies(page).nth(1);
  const bare = second.getByRole("region", { name: /Approval needed/ });
  const approve = bare.getByRole("button", { name: "Approve once" });
  await expect(approve).toBeDisabled({ timeout: 30_000 });
  await expect(approve).toHaveAccessibleDescription(/You can only deny it/);
  await expect(bare).toContainText("Approve is unavailable");
  await bare.getByRole("button", { name: "Deny" }).press("Enter");
  await expect(second).toContainText("The action was not run.", {
    timeout: 30_000,
  });

  await send(page, "fixture:approval");
  const third = replies(page)
    .nth(2)
    .getByRole("region", { name: /Approval needed/ });
  await expect(third).toContainText("/sandbox", { timeout: 30_000 });
  await third.getByRole("button", { name: "Deny" }).press("Enter");
  await expectState(replies(page).nth(2), "Completed");

  // A run stopped while it waited no longer asks for the approval.
  await send(page, "fixture:approval");
  const fourth = replies(page).nth(3);
  const waiting = fourth.getByRole("region", { name: /Approval needed/ });
  await expect(waiting).toBeVisible({ timeout: 30_000 });
  await fourth.getByRole("button", { name: "Stop" }).click();
  await expectState(fourth, "Cancelled");
  await expect(waiting).toHaveCount(0);
  await page.reload();
  await fourth.getByRole("button", { name: "Show activity" }).click();
  await expect(fourth.locator(".approval-resolved")).toBeVisible();
  await expect(waiting).toHaveCount(0);

  // A file change shown completely can still be approved.
  await send(page, "fixture:approval-file");
  const fifth = replies(page).nth(4);
  const whole = fifth.getByRole("region", { name: /Approval needed/ });
  await expect(whole).toContainText("notes/plan.md", { timeout: 30_000 });
  await expect(whole).toContainText("Approving runs this exact action once.");
  await whole.getByRole("button", { name: "Approve once" }).click();
  await expect(fifth).toContainText("The action ran.", { timeout: 30_000 });
  expect(dialogs).toEqual([]);
});

test("switching projects keeps conversations and streams apart", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await signInAndFinishSetup(page, slot.origin, await slot.issueOwnerCode());
  await page.goto(`${slot.origin}/chat`);
  await expect(page.getByText("No conversations yet.")).toBeVisible();
  const first = page.url();
  const turn = page.waitForResponse(
    (response) =>
      response.url().includes("/turns") &&
      response.request().method() === "POST",
  );
  await send(page, "fixture:long");
  const { runId } = (await (await turn).json()) as { runId: string };
  await expect(replies(page).first()).toContainText("Working on", {
    timeout: 30_000,
  });

  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("textbox", { name: "Project name" }).fill("Second");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("combobox", { name: "Project" })).toHaveValue(
    /[0-9a-f-]{36}/,
  );
  await expect(page.getByText("No conversations yet.")).toBeVisible();
  await expect(replies(page)).toHaveCount(0);
  await scan(page);

  // The first run's events are refused to this page and never shown on it.
  const status = await page.evaluate(async (runId) => {
    const project = new URLSearchParams(window.location.search).get("project");
    const response = await fetch(
      `/api/runs/${runId}/events?project=${project}`,
    );
    await response.body?.cancel();
    return response.status;
  }, runId);
  expect(status).toBe(404);
  await send(page, "fixture:stream");
  await expectState(replies(page).first(), "Completed");
  await expect(replies(page)).toHaveCount(1);
  await expect(page.getByRole("main")).not.toContainText("long task");

  await page.goto(`${slot.origin}/chat?project=unverified`);
  await expect(page.getByText("This project does not exist.")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);

  // The sidebar carries the selected project to Documents and back.
  await page.goto(`${slot.origin}/chat`);
  const selector = page.getByRole("combobox", { name: "Project" });
  await selector.selectOption({ label: "Second" });
  await expect(page.getByText(/fixture:stream/).first()).toBeVisible();
  const second = await selector.inputValue();
  await page.getByRole("link", { name: "Documents" }).click();
  await expect(page).toHaveURL(`${slot.origin}/documents?project=${second}`);
  const chosen = page.getByRole("combobox", { name: "Project" });
  await expect(chosen).toHaveValue(second);
  await chosen.selectOption({ index: 0 });
  const other = await chosen.inputValue();
  await page
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("link", { name: "AI Chat" })
    .click();
  await expect(page).toHaveURL(`${slot.origin}/chat?project=${other}`);
  await page.goto(`${slot.origin}/documents?project=${second}`);
  await page.getByRole("link", { name: "Search" }).click();
  await expect(page).toHaveURL(`${slot.origin}/search?project=${second}`);
  await expect(page.getByRole("combobox", { name: "Project" })).toHaveValue(
    second,
  );
  await page.goto(
    `${slot.origin}/search?project=00000000-0000-4000-8000-000000000000`,
  );
  await expect(page.getByText("This project does not exist.")).toBeVisible();
  await page.goto(
    `${slot.origin}/documents?project=00000000-0000-4000-8000-000000000000`,
  );
  await expect(page.getByText("This project does not exist.")).toBeVisible();

  // The first project's run is still open there.
  await page.goto(first);
  await page.getByRole("link", { name: /fixture:long/ }).click();
  const reply = replies(page).first();
  await reply.getByRole("button", { name: "Stop" }).click();
  await expectState(reply, "Cancelled");
});

test("a streaming reply is not drawn again for every piece of text", async ({
  page,
  slot,
}) => {
  // No worker runs. The page gets a scripted stream of many small pieces.
  await page.addInitScript(() => {
    class ScriptedSource extends EventTarget {
      static readonly CLOSED = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        super();
        const runId = /runs\/([^/]+)/.exec(url)![1];
        let seq = 0;
        const timer = setInterval(() => {
          seq += 1;
          const data = JSON.stringify({
            seq,
            runId,
            type: "message.delta",
            messageId: "m",
            text: `w${seq} `,
          });
          this.dispatchEvent(new MessageEvent("run_event", { data }));
          if (seq === 150) clearInterval(timer);
        }, 10);
        this.close = () => clearInterval(timer);
      }
      close: () => void;
    }
    Object.assign(window, { EventSource: ScriptedSource });
    const drawn: { text: string; at: number }[] = [];
    Object.assign(window, { drawn });
    new MutationObserver(() => {
      const text =
        /w1 .*/.exec(
          document.querySelector('[data-role="assistant"]')?.textContent ?? "",
        )?.[0] ?? "";
      if (text && text !== drawn.at(-1)?.text)
        drawn.push({ text, at: performance.now() });
    }).observe(document, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  await signInAndFinishSetup(page, slot.origin, await slot.issueOwnerCode());
  await page.goto(`${slot.origin}/chat`);
  await send(page, "fixture:stream");
  await expect(replies(page).first()).toContainText("w150");
  const drawn = await page.evaluate(
    () =>
      (window as unknown as { drawn: { text: string; at: number }[] }).drawn,
  );
  const elapsed = drawn.at(-1)!.at - drawn[0]!.at;
  // The text grows while it streams, at most once in 150 ms.
  expect(drawn.length).toBeGreaterThan(2);
  expect(drawn.length).toBeLessThanOrEqual(elapsed / 150 + 2);
});
