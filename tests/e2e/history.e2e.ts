import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "./fixtures.js";

test.use({ fixtureProvider: true });

async function scan(page: Page) {
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
}

async function signIn(page: Page, origin: string, code: string) {
  await page.goto(`${origin}/onboarding`);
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
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
}

test("owner denies a waiting action from Approvals and finds the run", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await signIn(page, slot.origin, await slot.issueOwnerCode());

  await page.goto(`${slot.origin}/chat`);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:approval");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("button", { name: "Deny" })).toBeVisible({
    timeout: 30_000,
  });

  const link = page.getByRole("link", { name: "Approvals 1 pending" });
  await expect(link).toBeVisible({ timeout: 30_000 });
  await link.click();
  await expect(
    page.getByRole("group", { name: "Action to approve" }),
  ).toBeVisible();
  await scan(page);
  await page.getByRole("button", { name: "Deny" }).press("Enter");
  await expect(
    page.getByText("Nothing is waiting for a decision."),
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    page.getByRole("list", { name: "Past" }).getByText("Not carried out"),
  ).toBeVisible();

  await page.getByRole("link", { name: "Runs", exact: true }).click();
  const row = page.getByRole("list", { name: "Runs" }).getByRole("listitem");
  await expect(async () => {
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(row).toContainText("Completed", { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await scan(page);
  await row.getByRole("link", { name: /^Run of/ }).click();
  await expect(page.getByRole("heading", { name: "Timeline" })).toBeVisible();
  await expect(page.getByText("Approval resolved")).toBeVisible();
  await expect(page.getByRole("link", { name: "Export JSON" })).toBeVisible();
  await scan(page);
});

test("Approvals offers only Deny for a file change it cannot show completely", async ({
  page,
  slot,
}, info) => {
  await slot.startWorker();
  await signIn(page, slot.origin, await slot.issueOwnerCode());
  await page.goto(`${slot.origin}/chat`);
  await page
    .getByRole("textbox", { name: "Message" })
    .fill("fixture:approval-files");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("button", { name: "Deny" })).toBeVisible({
    timeout: 30_000,
  });

  await page.getByRole("link", { name: "Approvals 1 pending" }).click();
  const approve = page.getByRole("button", { name: "Approve once" });
  await expect(approve).toBeDisabled();
  await expect(approve).toHaveAccessibleDescription(
    /a change is longer than shown here\. You can only deny it/,
  );
  for (const theme of ["light", "dark"]) {
    await page.getByLabel("Color theme").selectOption(theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await scan(page);
    await page.locator(".approval-prompt").screenshot({
      path: info.outputPath(`approvals-cut-${theme}-${info.project.name}.png`),
    });
  }
  await page.getByRole("button", { name: "Deny" }).press("Enter");
  await expect(
    page.getByText("Nothing is waiting for a decision."),
  ).toBeVisible({ timeout: 30_000 });
});

test("a failed run shows its stored message in chat and on its page", async ({
  page,
  slot,
}) => {
  // The fixture cannot report a native provider failure; it refuses a name
  // it has no script for with its own stored message.
  const message = "No fixture script has this name.";
  await slot.startWorker();
  await signIn(page, slot.origin, await slot.issueOwnerCode());

  await page.goto(`${slot.origin}/chat`);
  await page
    .getByRole("textbox", { name: "Message" })
    .fill("fixture:no-such-script");
  await page.getByRole("button", { name: "Send" }).click();
  const notice = page.locator(".run-notice", { hasText: "The run failed" });
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await expect(notice).toContainText(message);

  await page.getByRole("link", { name: "Runs", exact: true }).click();
  const row = page.getByRole("list", { name: "Runs" }).getByRole("listitem");
  await expect(async () => {
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(row).toContainText("Failed", { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await row.getByRole("link", { name: /^Run of/ }).click();
  await expect(page.getByRole("region", { name: "Outcome" })).toContainText(
    message,
  );
  for (const label of ["Agent version", "Policy version"])
    await expect(
      page.getByRole("term").filter({ hasText: label }).locator("+ dd"),
    ).toHaveText("Built-in chat");
  await scan(page);
});

test("all projects lead to an approval waiting in a second project", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await signIn(page, slot.origin, await slot.issueOwnerCode());
  await page.goto(`${slot.origin}/chat`);
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("textbox", { name: "Project name" }).fill("Second");
  await page.keyboard.press("Enter");
  const project = page.getByRole("combobox", { name: "Project" });
  // The new project opens as a new page.
  await expect(project.locator("option:checked")).toHaveText("Second");
  // A message typed before the page hydrates is lost, so retry until it holds.
  const composer = page.getByRole("textbox", { name: "Message" });
  const sendButton = page.getByRole("button", { name: "Send" });
  await expect(async () => {
    await composer.fill("fixture:approval");
    await expect(sendButton).toBeEnabled({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await sendButton.click();
  await expect(page.getByRole("button", { name: "Deny" })).toBeVisible({
    timeout: 30_000,
  });

  // The Overview without a filter shows all projects.
  await page.goto(slot.origin);
  await expect(
    page.getByRole("link", { name: "Approvals 1 pending" }),
  ).toBeVisible({ timeout: 30_000 });
  await page.getByRole("link", { name: "Review waiting approval" }).click();
  const prompt = page.getByRole("group", { name: "Action to approve" });
  await expect(prompt).toBeVisible();
  await expect(project.locator("option:checked")).toHaveText("Second");

  await page.goto(slot.origin);
  await page.getByRole("link", { name: "Approvals 1 pending" }).click();
  await expect(prompt).toBeVisible();
  await scan(page);
});

test("owner exports a whole conversation from the chat page", async ({
  page,
  slot,
}, info) => {
  await slot.startWorker();
  await signIn(page, slot.origin, await slot.issueOwnerCode());
  await page.goto(`${slot.origin}/chat`);
  const exporter = page.getByText("Export", { exact: true });
  await expect(page.getByText("No conversations yet.")).toBeVisible();
  // There is nothing to export before the first message.
  await expect(exporter).toBeHidden();
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("fixture:markdown");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(
    page.getByRole("button", { name: "Branch from this reply" }),
  ).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Branch from this reply" }).click();
  await expect(page.getByText("This branch starts here.")).toBeVisible();
  await composer.fill("fixture:no-such-script");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(
    page.locator(".run-notice", { hasText: "The run failed" }),
  ).toBeVisible({ timeout: 30_000 });

  await exporter.click();
  await expect(page.getByText("not searched for secrets")).toBeVisible();
  const { width, height } = page.viewportSize()!;
  for (const theme of ["light", "dark"]) {
    await page.getByLabel("Color theme").selectOption(theme);
    for (const size of info.project.name === "desktop"
      ? [width, 390]
      : [width]) {
      await page.setViewportSize({ width: size, height });
      await scan(page);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        ),
      ).toBe(0);
      await page.screenshot({
        path: info.outputPath(`export-${theme}-${size}.png`),
      });
    }
  }
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export JSON" }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toMatch(/^conversation-.*\.json$/);
  const file = JSON.parse(await readFile(await saved.path(), "utf8")) as {
    branches: { messages: { status: string }[] }[];
  };
  expect(
    file.branches.map((branch) => branch.messages.map((m) => m.status)),
  ).toEqual([
    ["completed", "completed"],
    ["completed", "failed"],
  ]);
});

test("a live turn says which project it waits for, and can be stopped", async ({
  page,
  slot,
}, info) => {
  // No worker runs, and no message reaches a provider: the test turns the two
  // queued test runs into live ones, the first of them running.
  await signIn(page, slot.origin, await slot.issueOwnerCode());
  const second = randomUUID();
  await page.evaluate(async (id) => {
    await fetch("/api/projects", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-FounderOS-Request": "1",
      },
      body: JSON.stringify({ id, name: "Second" }),
    });
  }, second);
  for (const path of ["/chat", `/chat?project=${second}`]) {
    await page.goto(`${slot.origin}${path}`);
    await page.getByRole("textbox", { name: "Message" }).fill("Hello");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(
      page.getByText("Queued. Waiting for the background worker"),
    ).toBeVisible({ timeout: 30_000 });
  }
  await slot.execute(`
    SET session_replication_role = replica;
    UPDATE runs SET provider_id = 'codex-app-server', billing_mode = 'plan';
    UPDATE runs SET state = 'running', owner_id = 'worker:e2e',
      started_at = now(), lease_expires_at = now() + interval '1 hour'
      WHERE project_id <> '${second}';
  `);
  const waiting = page.getByText(
    'Waiting for the live reply in the project "Default project" to end',
  );
  const { width, height } = page.viewportSize()!;
  const check = async (name: string) => {
    await expect(waiting).toBeVisible({ timeout: 30_000 });
    for (const theme of ["light", "dark"]) {
      await page.getByLabel("Color theme").selectOption(theme);
      for (const size of info.project.name === "desktop"
        ? [width, 390]
        : [width]) {
        await page.setViewportSize({ width: size, height });
        await scan(page);
        await page.screenshot({
          path: info.outputPath(`${name}-${theme}-${size}.png`),
        });
      }
      await page.setViewportSize({ width, height });
    }
  };
  // The page loaded it as a test run, which it does not read again.
  await page.reload();
  await check("waiting-chat");
  const chat = page.url();
  await page.goto(`${slot.origin}/runs?project=${second}`);
  await page.getByRole("link", { name: /^Run of/ }).click();
  await check("waiting-run");
  await page.goto(chat);
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.locator('article[data-state="cancelled"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(waiting).toHaveCount(0);
});
