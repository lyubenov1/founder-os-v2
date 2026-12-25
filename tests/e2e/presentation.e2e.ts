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
  await input.press("Enter");
  await expect(
    page.getByText(/^That code is invalid or expired\./),
  ).toBeVisible();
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
