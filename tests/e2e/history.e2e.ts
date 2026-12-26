import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

test.use({ fixtureProvider: true });

async function scan(page: Page) {
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
}

test("owner denies a waiting action from Approvals and finds the run", async ({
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
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();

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
