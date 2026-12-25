import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";
import { test } from "./fixtures.js";

test("owner captures a signal, adds a claim, assesses it and saves an insight", async ({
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
  await expect(page.getByText("No signals captured")).toBeVisible();
  const text = page.getByLabel("Text", { exact: true });
  const capture = page.getByRole("button", { name: "Capture", exact: true });
  await expect(capture).toBeEnabled();
  await text.fill("We doubled revenue in a week. <b>Buy now</b>");
  await page.getByLabel("Title (optional)").fill("Growth post");
  await capture.click();
  await expect(
    page.getByRole("heading", { name: "Growth post" }),
  ).toBeVisible();

  const status = page.getByRole("main").getByRole("status").first();
  await page.getByLabel("Statement").fill("Revenue doubled");
  await page.getByLabel("Exact excerpt").fill("doubled revenue");
  await page.getByRole("button", { name: "Add claim" }).click();
  await expect(status).toHaveText("Claim added.");

  await page.getByLabel("Verdict").selectOption("promotional");
  await page.getByLabel("Summary").fill("Reads like an advertisement.");
  await page.getByLabel("Novelty score").selectOption("2");
  await page.getByLabel("Novelty reason").fill("Seen often.");
  await page.getByRole("button", { name: "Save assessment" }).click();
  await expect(status).toHaveText("Assessment saved.");
  await expect(
    page.getByText("Weighted score 2 of 10, over 15% of the weight."),
  ).toBeVisible();

  await page.getByLabel("Insight", { exact: true }).fill("Treat as marketing");
  await page.getByLabel("What it implies").fill("Ask for numbers.");
  await page.getByRole("checkbox", { name: "Revenue doubled" }).check();
  await page.getByRole("button", { name: "Save insight" }).click();
  await expect(status).toHaveText("Insight saved.");
  await expect(page.getByText("Unsupported", { exact: true })).toBeVisible();

  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);

  // A correction form left open must not overwrite a newer correction.
  const claim = page
    .getByRole("region", { name: "Claims" })
    .getByRole("listitem")
    .first();
  await claim.getByRole("button", { name: "Correct", exact: true }).click();
  await claim.getByLabel("Statement").fill("Stale wording");
  await claim.getByLabel("Reason for the correction").fill("Mine");

  const other = await page.context().newPage();
  await other.goto(page.url());
  const theirs = other
    .getByRole("region", { name: "Claims" })
    .getByRole("listitem")
    .first();
  await theirs.getByRole("button", { name: "Correct", exact: true }).click();
  await theirs.getByLabel("Statement").fill("Newer wording");
  await theirs.getByLabel("Reason for the correction").fill("Theirs");
  await theirs.getByRole("button", { name: "Save correction" }).click();
  await expect(
    other.getByRole("main").getByRole("status").first(),
  ).toContainText("Correction saved.");
  await other.close();

  // Reloads the claim under the still open form.
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(status).toHaveText("Archived. Nothing was deleted.");
  await claim.getByRole("button", { name: "Save correction" }).click();
  await expect(status).toContainText("was corrected since you loaded it");
  await expect(
    claim.getByRole("paragraph").filter({ hasText: "Newer wording" }),
  ).toBeVisible();
  await expect(claim.getByLabel("Statement")).toHaveValue("Stale wording");

  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export Markdown" }).click();
  expect((await download).suggestedFilename()).toMatch(/^signal-.*\.md$/);

  await page.getByRole("link", { name: "All signals" }).click();
  await page.getByRole("button", { name: "Insights", exact: true }).click();
  await expect(page.getByText("Treat as marketing")).toBeVisible();

  await page.getByRole("button", { name: "Signals", exact: true }).click();
  await expect(capture).toBeEnabled();
  await text.fill("We doubled revenue in a week. <b>Buy now</b>");
  await capture.click();
  await expect(status).toContainText("already captured");
  // The first capture stays as it was.
  await expect(
    page.getByRole("heading", { name: "Growth post" }),
  ).toBeVisible();
});
