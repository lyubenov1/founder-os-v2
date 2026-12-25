import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";
import { test } from "./fixtures.js";

test("owner proposes a saved insight into a document", async ({
  page,
  slot,
}) => {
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

  await page.getByRole("link", { name: "Signals", exact: true }).click();
  const capture = page.getByRole("button", { name: "Capture", exact: true });
  await expect(capture).toBeEnabled();
  await page.getByLabel("Text", { exact: true }).fill("Buyers want exports.");
  await page.getByLabel("Title (optional)").fill("Forum post");
  await capture.click();
  await expect(page.getByRole("heading", { name: "Forum post" })).toBeVisible();
  await page.getByLabel("Insight", { exact: true }).fill("Exports matter");
  await page.getByLabel("What it implies").fill("Ask buyers.");
  await page.getByRole("button", { name: "Save insight" }).click();
  await page
    .getByRole("link", { name: "Propose as knowledge: Exports matter" })
    .click();

  await page.getByLabel("Path").fill("knowledge/exports.md");
  await page.getByLabel("Title").fill("Exports");
  await page.getByRole("button", { name: "Create proposal" }).click();
  await expect(
    page.getByRole("heading", { name: "Review: Exports" }),
  ).toBeVisible();
  await expect(page.getByText("The written document says so.")).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.getByRole("button", { name: "Approve and apply" }).click();
  await expect(page.getByText("Approved and applied.")).toBeVisible();
  await expect(page.getByRole("link", { name: /Insight from/ })).toBeVisible();
});
