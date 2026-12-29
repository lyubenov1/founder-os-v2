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

test("a code of the wrong shape is called a wrong code", async ({
  page,
  slot,
}) => {
  await page.goto(slot.origin);
  const input = page.getByLabel("One-time code");
  await input.fill("not a code");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("status")).toHaveText(
    /^That code is invalid or expired\./,
  );
  // The emptied field is ready for the next code.
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
});

/** Whether the page can be scrolled sideways. */
const overflow = (page: Page) =>
  page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth - root.clientWidth;
  });

test("a saved document can be proposed as knowledge, and its editor comes into view", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  await page.goto(`${slot.origin}/documents`);
  await page.getByLabel("New file").fill("knowledge/ports.md");
  await page.getByRole("button", { name: "Start" }).click();
  await expect(
    page.getByRole("heading", { name: "knowledge/ports.md" }),
  ).toBeFocused();
  await page
    .getByRole("textbox", { name: "Markdown text" })
    .fill("# Ports\n\nQueues grow in winter.\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  // The result is in view where the button is, not only at the top.
  await expect(page.getByText("Saved.", { exact: true })).toBeInViewport();

  // Text over the limit is refused by its size, and stays in the editor.
  const editor = page.getByRole("textbox", { name: "Markdown text" });
  const saved = await editor.inputValue();
  await editor.fill("a".repeat(1024 * 1024 + 1));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("The text is larger than 1 MiB.")).toBeVisible();
  await editor.fill(saved);

  await page.getByRole("button", { name: "Revision 1" }).click();
  await expect(
    page.getByRole("heading", { name: "Revision 1", level: 3 }),
  ).toBeVisible();
  await page
    .getByRole("link", { name: "Propose as knowledge from the saved revision" })
    .click();
  await expect(
    page.getByRole("heading", { name: /^New proposal from:/ }),
  ).toBeVisible();

  await page.goto(`${slot.origin}/search`);
  await page.getByRole("searchbox", { name: "Words" }).fill("winter");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(
    page.getByText("knowledge/ports.md", { exact: true }),
  ).toBeVisible();
});

test("a decision in chat updates the count in the sidebar at once", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await signIn(page, slot);
  // Only the event may refresh the count: the timer never fires.
  await page.addInitScript(() => {
    const original = window.setInterval.bind(window);
    window.setInterval = ((handler: TimerHandler, delay?: number) =>
      delay === 10_000 ? 0 : original(handler, delay)) as typeof setInterval;
  });
  await page.goto(`${slot.origin}/chat`);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:approval");
  await page.getByRole("button", { name: "Send" }).click();
  const deny = page.getByRole("button", { name: "Deny" });
  await expect(deny).toBeVisible({ timeout: 30_000 });
  // Read the count again now that an approval waits.
  await page.reload();
  const approvals = page.getByRole("link", { name: /^Approvals/ });
  await expect(approvals).toContainText("1 pending");
  await deny.click();
  await expect(approvals).not.toContainText("pending");
});

test("chat fits a phone and says when a conversation is missing", async ({
  page,
  slot,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, slot);
  await page.goto(`${slot.origin}/chat`);
  await expect(page.getByText("No conversations yet.")).toBeVisible();
  expect(await overflow(page)).toBe(0);

  await page.goto(`${slot.origin}/chat/00000000-0000-4000-8000-000000000000`);
  await expect(
    page.getByRole("heading", { name: "Conversation not found", level: 1 }),
  ).toBeVisible();

  await page.goto(`${slot.origin}/no-such-page`);
  await expect(
    page.getByRole("heading", { name: "Page not found" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Go to Overview" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
});

test("a link on another site is refused and says how to open the page", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  const elsewhere = "http://elsewhere.invalid/";
  await page.context().route(elsewhere, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<a href="${slot.origin}/documents">Open</a>`,
    }),
  );
  await page.goto(elsewhere);
  const opened = page.waitForResponse(`${slot.origin}/documents`);
  await page.getByRole("link", { name: "Open" }).click();
  expect((await opened).status()).toBe(404);
  await expect(
    page.getByRole("heading", { name: "Link from another site refused" }),
  ).toBeVisible();
  await expect(
    page.getByText("enter its address in the browser"),
  ).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);

  await page.goto(`${slot.origin}/documents`);
  await expect(
    page.getByRole("navigation", { name: "Workspace" }),
  ).toBeVisible();
});

test("an unchosen document is not called added", async ({ page, slot }) => {
  await signIn(page, slot);
  await page.goto(`${slot.origin}/documents`);
  await page.getByLabel("New file").fill("knowledge/extra.md");
  await page.getByRole("button", { name: "Start" }).click();
  await page.getByRole("textbox", { name: "Markdown text" }).fill("# Extra\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

  await page.goto(`${slot.origin}/chat`);
  await page.getByText(/^Context: 0 documents,/).click();
  const extra = page.getByRole("checkbox", { name: /extra/ });
  await expect(extra).toHaveAccessibleName(/not included/);
  await extra.check();
  await expect(extra).toHaveAccessibleName(/added for this turn/);
});

test("a cut conversation list says so", async ({ page, slot }) => {
  await signIn(page, slot);
  const at = "2026-01-02T03:04:05.000Z";
  await page.route("**/api/conversations*", (route) =>
    route.fulfill({
      json: {
        conversations: Array.from({ length: 100 }, (_, index) => ({
          id: crypto.randomUUID(),
          title: `Conversation ${index}`,
          createdAt: at,
          updatedAt: at,
        })),
      },
    }),
  );
  await page.goto(`${slot.origin}/chat`);
  const list = page.getByRole("navigation", { name: "Conversations" });
  await expect(
    list.getByText("Only the 100 most recent conversations are listed."),
  ).toBeVisible();
  await expect(list.getByRole("link", { name: "Runs" })).toBeVisible();
});

test("each page names itself in the browser tab", async ({ page, slot }) => {
  await signIn(page, slot);
  for (const [path, name] of [
    ["/", "Overview"],
    ["/documents", "Documents"],
    ["/search", "Search"],
    ["/signals", "Signals"],
    ["/opportunities", "Opportunities"],
    ["/ventures", "Ventures"],
    ["/memory", "Knowledge review"],
    ["/onboarding", "Onboarding"],
    ["/chat", "AI Chat"],
    ["/runs", "Runs"],
    ["/approvals", "Approvals"],
    ["/settings", "Settings"],
  ]) {
    await page.goto(`${slot.origin}${path}`);
    await expect(page).toHaveTitle(`${name} · FounderOS`);
  }
});

test("an unknown project is the page heading", async ({ page, slot }) => {
  await signIn(page, slot);
  await page.goto(
    `${slot.origin}/signals?project=00000000-0000-4000-8000-000000000000`,
  );
  await expect(
    page.getByRole("heading", {
      name: "This project does not exist.",
      level: 1,
    }),
  ).toBeVisible();
});

test("starter preferences can be loaded again and an edit is not lost unasked", async ({
  page,
  slot,
}) => {
  let failures = 1;
  await page.route("**/api/documents/preferences", (route) =>
    route.request().method() === "GET" && failures-- > 0
      ? route.fulfill({ status: 503, json: {} })
      : route.fallback(),
  );
  await openOnboarding(page, slot);
  const panel = page.getByRole("region", { name: "Starter preferences" });
  await expect(panel).not.toContainText("Optional files");
  await panel.getByRole("button", { name: "Try again" }).click();
  const strategy = panel.getByRole("textbox", { name: "brain/strategy.md" });
  await expect(strategy).toBeVisible();
  // The panel comes before the buttons that end setup.
  const finish = page.getByRole("button", { name: "Finish setup" });
  expect((await panel.boundingBox())!.y).toBeLessThan(
    (await finish.boundingBox())!.y,
  );

  await strategy.fill("# Strategy\n\nNot added yet.\n");
  // Staying records nothing and leaves the buttons usable.
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.dismiss();
  });
  await finish.click();
  await expect.poll(() => dialogs).toEqual(["confirm"]);
  await expect(strategy).toHaveValue("# Strategy\n\nNot added yet.\n");
  await expect(finish).toHaveText("Finish setup");
  await expect(finish).toHaveAttribute("aria-disabled", "false");
  await panel.getByRole("button", { name: "Add preferences" }).click();
  await expect(panel.getByText("Saved your preferences.")).toBeVisible();
  // Once added, finishing asks nothing.
  await finish.click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
  await expect(page).toHaveTitle("Overview · FounderOS");
  expect(dialogs).toEqual(["confirm"]);
});

/** Signs in on the onboarding page, which stays open. */
async function openOnboarding(page: Page, slot: Slot) {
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
}

/** Edits a starter text without adding it, and accepts every question. */
async function editStarter(page: Page, slot: Slot) {
  await openOnboarding(page, slot);
  const strategy = page.getByRole("textbox", { name: "brain/strategy.md" });
  await strategy.fill("# Strategy\n\nNot added yet.\n");
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.accept();
  });
  return {
    strategy,
    dialogs,
    finish: page.getByRole("button", { name: "Finish setup" }),
  };
}

test("finishing with an unadded starter edit asks once", async ({
  page,
  slot,
}) => {
  const { finish, dialogs } = await editStarter(page, slot);
  await finish.click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
  expect(dialogs).toEqual(["confirm"]);
});

test("a failed finish keeps the edit and can be tried again", async ({
  page,
  slot,
}) => {
  let failures = 1;
  await page.route("**/api/onboarding", (route) =>
    route.request().method() === "PUT" && failures-- > 0
      ? route.abort()
      : route.fallback(),
  );
  const { strategy, finish, dialogs } = await editStarter(page, slot);
  await finish.click();
  await expect(page.getByText(/^Could not save your choice\./)).toBeVisible();
  await expect(finish).toHaveText("Finish setup");
  await expect(finish).toHaveAttribute("aria-disabled", "false");
  await expect(
    page.getByRole("button", { name: "Skip for now" }),
  ).toHaveAttribute("aria-disabled", "false");
  await expect(strategy).toHaveValue("# Strategy\n\nNot added yet.\n");

  await finish.click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
  // One question for each try, none on leaving.
  expect(dialogs).toEqual(["confirm", "confirm"]);
});

test("the collapsed sidebar keeps the approval count inside the rail", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await signIn(page, slot);
  await page.goto(`${slot.origin}/chat`);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:approval");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("button", { name: "Deny" })).toBeVisible({
    timeout: 30_000,
  });
  await page.goto(`${slot.origin}/approvals`);
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  const rail = (await page.locator("#workspace-sidebar").boundingBox())!;
  for (const target of [
    page.locator(".nav-count"),
    page.getByRole("link", { name: /^Approvals/ }),
  ]) {
    const box = (await target.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(rail.x + rail.width - 4);
  }
});

test("at 768 px a page name keeps room inside its highlight", async ({
  page,
  slot,
}) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await signIn(page, slot);
  await page.goto(`${slot.origin}/opportunities`);
  const link = page.getByRole("link", { name: "Opportunities" });
  const label = link.locator(".side-label");
  const outer = (await link.boundingBox())!;
  const inner = (await label.boundingBox())!;
  expect(outer.x + outer.width - (inner.x + inner.width)).toBeGreaterThan(4);
});

test("a control reached by keyboard is not under the page message", async ({
  page,
  slot,
}) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await signIn(page, slot);
  await page.goto(`${slot.origin}/documents`);
  await page.getByLabel("New file").fill("knowledge/focus.md");
  await page.getByRole("button", { name: "Start" }).click();
  await page.getByRole("textbox", { name: "Markdown text" }).fill("# Focus\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const message = page.getByText("Saved.", { exact: true });
  await expect(message).toBeInViewport();
  // At once and finished, unlike a wheel turn, before the keys are pressed.
  await page.evaluate(() =>
    window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }),
  );
  // Back up the page by keyboard until the focus is above the old place.
  for (let step = 0; step < 6; step++) await page.keyboard.press("Shift+Tab");
  const banner = (await message.boundingBox())!;
  const focused = (await page.locator(":focus").boundingBox())!;
  expect(focused.y).toBeGreaterThanOrEqual(banner.y + banner.height);
});
