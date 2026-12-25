import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";
import { test } from "./fixtures.js";

test("owner searches a document, opens it, excludes and includes it", async ({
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

  // A project list that cannot be loaded is said, and can be retried.
  await page.route("**/api/projects", (route) => route.abort());
  await page.goto(`${slot.origin}/search`);
  const button = page.getByRole("button", { name: "Search", exact: true });
  const failed = page.getByText("The projects could not be loaded");
  await expect(failed).toBeVisible();
  await expect(button).toBeDisabled();
  await page.unroute("**/api/projects");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(button).toBeEnabled();
  const id = await page.getByLabel("Project").inputValue();
  await page.route("**/api/projects", (route) => route.abort());
  await page.goto(`${slot.origin}/search?project=${id}`);
  await expect(failed).toBeVisible();
  await expect(button).toBeDisabled();
  await page.unroute("**/api/projects");

  await page.goto(`${slot.origin}/documents`);
  const status = page.getByRole("main").getByRole("status").first();
  await page.getByLabel("New file").fill("knowledge/notes.md");
  await page.getByRole("button", { name: "Start" }).click();
  await page
    .getByRole("textbox", { name: "Markdown text" })
    .fill("# Notes\n\nA pelican <b>lands</b>.\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(status).toHaveText("Saved.");

  await page.getByRole("link", { name: "Search" }).click();
  await expect(page.getByText("Text search only")).toBeVisible();
  const words = page.getByLabel("Words");
  await words.fill("pelican");
  await expect(
    page.getByRole("button", { name: "Search", exact: true }),
  ).toBeEnabled();
  await words.press("Enter");
  await expect(status).toHaveText("1 matching passage.");
  await expect(page.getByText("A pelican <b>lands</b>.")).toBeVisible();
  await page.getByRole("button", { name: "notes", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Matching passage" }),
  ).toBeVisible();

  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);

  await page.goto(`${slot.origin}/documents`);
  await page.getByRole("button", { name: "notes", exact: true }).click();
  await page.getByRole("button", { name: "Exclude from search" }).click();
  await expect(status).toHaveText("Excluded. The file is kept.");
  await page.goto(`${slot.origin}/search`);
  await words.fill("pelican");
  await expect(
    page.getByRole("button", { name: "Search", exact: true }),
  ).toBeEnabled();
  await words.press("Enter");
  await expect(status).toHaveText("No matches.");

  await page.goto(`${slot.origin}/documents`);
  await page.getByRole("button", { name: "Include notes again" }).click();
  await expect(status).toHaveText("Included again.");
});
