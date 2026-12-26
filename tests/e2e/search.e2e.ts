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
  const editor = page.getByRole("textbox", { name: "Markdown text" });
  await page.getByRole("button", { name: "Owner profile" }).click();
  await editor.fill("Profile of a heron.\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(status).toHaveText("Saved.");
  await page.getByLabel("New file").fill("knowledge/notes.md");
  await page.getByRole("button", { name: "Start" }).click();
  await editor.fill("# Notes\n\nA pelican <b>lands</b>.\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(status).toHaveText("Saved.");

  await page.getByRole("link", { name: "Search" }).click();
  // The mode is not claimed before an answer says it.
  const textOnly = page.getByText("Text search only");
  await expect(page.getByLabel("Words")).toBeEnabled();
  await expect(textOnly).toBeHidden();
  const words = page.getByLabel("Words");
  await words.fill("pelican");
  await expect(
    page.getByRole("button", { name: "Search", exact: true }),
  ).toBeEnabled();
  await words.press("Enter");
  await expect(status).toHaveText("1 matching passage.");
  await expect(textOnly).toBeVisible();
  await expect(page.getByText("A pelican <b>lands</b>.")).toBeVisible();

  // Opening says so while it loads, then moves the focus to the document.
  const detail = (url: URL) => /^\/api\/documents\/[^/]+$/.test(url.pathname);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(detail, async (route) => {
    await held;
    await route.continue();
  });
  await page.getByRole("button", { name: "notes", exact: true }).click();
  await expect(status).toHaveText("Opening the document…");
  release();
  await expect(
    page.getByRole("heading", { name: "notes", exact: true }),
  ).toBeFocused();
  await page.unroute(detail);
  await expect(
    page.getByRole("heading", { name: "Matching passage" }),
  ).toBeVisible();

  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);

  // The opened result links to the document, also the owner profile.
  const inDocuments = page.getByRole("link", { name: "Open in Documents" });
  await inDocuments.click();
  await expect(editor).toHaveValue("# Notes\n\nA pelican <b>lands</b>.\n");
  await page.goBack();
  await page.getByLabel("Include owner profile").check();
  await words.fill("heron");
  await words.press("Enter");
  await expect(status).toHaveText("1 matching passage.");
  await page
    .getByRole("region", { name: "Results" })
    .getByRole("button")
    .first()
    .click();
  await inDocuments.click();
  await expect(editor).toHaveValue("Profile of a heron.\n");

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
