import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
  // Enter does nothing while the search from the address still runs, and both
  // searches find one passage, so wait for the text of the second.
  await expect(status).toHaveText("1 matching passage.");
  await expect(
    page.getByRole("button", { name: "Search", exact: true }),
  ).toBeEnabled();
  await page.getByLabel("Include owner profile").check();
  await words.fill("heron");
  await words.press("Enter");
  await expect(page.getByText("Profile of a heron.")).toBeVisible();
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

test("search lists matching records apart and comes back with Back", async ({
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

  // A signal, an insight and an opportunity, each with its own word.
  await page.getByRole("link", { name: "Signals", exact: true }).click();
  const capture = page.getByRole("button", { name: "Capture", exact: true });
  await expect(capture).toBeEnabled();
  await page
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("A walrus pays late.");
  await page
    .getByRole("textbox", { name: "Title (optional)", exact: true })
    .fill("Slow payer");
  await capture.click();
  await expect(page.getByRole("heading", { name: "Slow payer" })).toBeVisible();
  await page
    .getByRole("textbox", { name: "Insight", exact: true })
    .fill("Narwhals churn");
  await page
    .getByRole("textbox", { name: "What it implies", exact: true })
    .fill("Watch them.");
  await page.getByRole("button", { name: "Save insight" }).click();
  await expect(page.getByText("Narwhals churn").first()).toBeVisible();

  await page.getByRole("link", { name: "Opportunities" }).click();
  await page
    .getByRole("textbox", { name: "New opportunity name", exact: true })
    .fill("Reminders");
  await page.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Reminders" })).toBeVisible();
  await page.getByRole("button", { name: "Edit record" }).click();
  const recordPanel = page.getByRole("region", { name: "Record" });
  await recordPanel
    .getByRole("textbox", { name: "Problem", exact: true })
    .fill("Manatee invoices");
  await recordPanel.getByRole("button", { name: "Save", exact: true }).click();
  await expect(recordPanel.getByText("Saved.", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Search" }).click();
  const words = page.getByRole("searchbox", { name: "Words", exact: true });
  const status = page.getByRole("main").getByRole("status").first();
  const records = page.getByRole("region", { name: "Records" });
  const submit = page.getByRole("button", { name: "Search", exact: true });
  await words.fill("walrus");
  await words.press("Enter");
  await expect(status).toHaveText("0 matching passages. 1 matching record.");
  await expect(page.getByRole("region", { name: "Results" })).toBeHidden();
  await expect(records.getByText("No matching insight.")).toBeVisible();

  // The words are kept in the address, so Back shows the same search.
  await expect(page).toHaveURL(/[?&]q=walrus(&|$)/);
  await records.getByRole("link", { name: "Slow payer" }).click();
  await expect(page.getByRole("heading", { name: "Slow payer" })).toBeVisible();
  await page.goBack();
  await expect(words).toHaveValue("walrus");
  await expect(status).toHaveText("0 matching passages. 1 matching record.");

  await words.fill("narwhals");
  await words.press("Enter");
  await records.getByRole("link", { name: "Narwhals churn" }).click();
  await expect(page.getByRole("heading", { name: "Slow payer" })).toBeVisible();
  await page.goBack();

  // Enter does nothing while the search from the address still runs.
  await expect(records.getByText("Narwhals churn")).toBeVisible();
  await expect(submit).toBeEnabled();
  await words.fill("manatee");
  await words.press("Enter");
  await expect(status).toHaveText("0 matching passages. 1 matching record.");
  await records.getByRole("link", { name: "Reminders" }).click();
  await expect(page.getByRole("heading", { name: "Reminders" })).toBeVisible();
  await page.goBack();
  await expect(records.getByText("Reminders")).toBeVisible();
  await expect(submit).toBeEnabled();

  // A failed read is named and the other groups are still shown.
  await page.route("**/api/signals/insights?*", (route) => route.abort());
  await words.fill("walrus");
  await words.press("Enter");
  await expect(records.getByText("Insights could not be read.")).toBeVisible();
  await expect(records.getByRole("link", { name: "Slow payer" })).toBeVisible();
  await expect(status).not.toHaveText("No matches.");
  await page.unroute("**/api/signals/insights?*");

  await words.fill("dodo");
  await words.press("Enter");
  await expect(status).toHaveText("No matches.");
  await expect(records).toBeHidden();
});

test.describe("with an embedding service", () => {
  test.use({
    // eslint-disable-next-line no-empty-pattern -- Playwright needs the pattern
    embeddingsUrl: async ({}, use) => {
      const server = createServer((request, response) => {
        void (async () => {
          let body = "";
          for await (const part of request) body += String(part);
          const { input } = JSON.parse(body) as { input: string[] };
          // Birds point one way, whatever their name, and other text another.
          const vectors = input.map((text) =>
            /bird|pelican/i.test(text) ? [1, 0, 0, 0] : [0, 1, 0, 0],
          );
          response.end(
            JSON.stringify({
              data: vectors.map((embedding, index) => ({ index, embedding })),
            }),
          );
        })();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      await use(`http://127.0.0.1:${port}/v1/embeddings`);
      server.closeAllConnections();
      server.close();
    },
  });

  test("search finds a passage by its meaning", async ({ page, slot }) => {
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

    await page.goto(`${slot.origin}/documents`);
    const status = page.getByRole("main").getByRole("status").first();
    await page.getByLabel("New file").fill("knowledge/notes.md");
    await page.getByRole("button", { name: "Start" }).click();
    await page
      .getByRole("textbox", { name: "Markdown text" })
      .fill("A pelican lands.\n");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(status).toHaveText("Saved.");

    // No word of the search is in the document. The index follows the save.
    const words = page.getByLabel("Words");
    await expect(async () => {
      await page.goto(`${slot.origin}/search`);
      await expect(
        page.getByRole("button", { name: "Search", exact: true }),
      ).toBeEnabled();
      await words.fill("bird");
      await words.press("Enter");
      await expect(
        page.getByText("Searching by words and by meaning."),
      ).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    const results = page.getByRole("region", { name: "Results" });
    await expect(results.getByText("A pelican lands.")).toBeVisible();
    await expect(results.getByText("Similar in meaning")).toBeVisible();
  });
});
