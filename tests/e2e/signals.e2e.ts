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

test("the list keeps its view in the address and typed text asks before leaving", async ({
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
  await page.getByRole("link", { name: "Signals", exact: true }).click();
  const capture = page.getByRole("button", { name: "Capture", exact: true });
  // Not by label: the typed text would count as part of it.
  const text = page.getByRole("textbox", { name: "Text", exact: true });
  await expect(capture).toBeEnabled();
  await text.fill("Fees rose again.");

  // Leaving with typed text asks; staying keeps it.
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  await page.getByRole("link", { name: "Overview" }).click();
  expect(asked).toEqual(["beforeunload"]);
  await expect(text).toHaveValue("Fees rose again.");
  // The page's own navigation after a save does not ask.
  await capture.click();
  await expect(
    page.getByRole("heading", { name: "Untitled signal" }),
  ).toBeVisible();
  expect(asked).toEqual(["beforeunload"]);

  await page.getByRole("link", { name: "All signals" }).click();
  await expect(page.getByText("1 signal", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("listitem").getByText(/^Captured /),
  ).toBeVisible();
  await page.getByLabel("State").selectOption("inbox");
  await page.getByLabel("Search text").fill("fees");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page).toHaveURL(/[?&]state=inbox&q=fees(&|$)/);

  // A quick capture joins the list; the view and the typed text stay.
  await text.fill("Still typing.");
  await page.getByRole("button", { name: /^Capture a signal/ }).click();
  const quick = page.getByRole("dialog", { name: "Capture a signal" });
  const other = quick.getByRole("textbox", { name: "Text", exact: true });
  await other.fill("Late fees, second report.");
  await quick.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(quick).toContainText("Captured in the project");
  await quick.getByRole("button", { name: "Close" }).click();
  await expect(page.getByText("1–2 of 2 signals")).toBeVisible();
  await expect(page.getByText("Late fees, second report.")).toBeVisible();
  await expect(page).toHaveURL(/[?&]state=inbox&q=fees(&|$)/);
  await expect(page.getByLabel("State")).toHaveValue("inbox");
  await expect(page.getByLabel("Search text")).toHaveValue("fees");
  await expect(text).toHaveValue("Still typing.");
  await text.fill("");

  await page
    .getByRole("listitem")
    .filter({ hasText: "Fees rose again." })
    .getByRole("link")
    .click();
  await expect(
    page.getByRole("heading", { name: "Untitled signal" }),
  ).toBeVisible();
  await page.goBack();
  await expect(page.getByLabel("State")).toHaveValue("inbox");
  await expect(page.getByLabel("Search text")).toHaveValue("fees");

  // An optional field in the closed group is still reported.
  await page.getByRole("link", { name: "Overview" }).click();
  await page.getByRole("link", { name: "Signals", exact: true }).click();
  await expect(capture).toBeEnabled();
  const source = page.getByLabel("Source address");
  await page.getByText("Source and question").click();
  await source.fill("not an address");
  await page.getByText("Source and question").click();
  await expect(source).toBeHidden();
  await text.fill("Another text.");
  await capture.click();
  await expect(source).toBeVisible();
  await expect(source).toHaveValue("not an address");
  expect(
    await source.evaluate((el: HTMLInputElement) => el.validity.valid),
  ).toBe(false);
  await text.fill("");
  await source.fill("");

  // A value the list does not know is left out.
  await page.goto(`${page.url()}&state=deleted&offset=-5`);
  await expect(page.getByLabel("State")).toHaveValue("");
  expect(asked).toEqual(["beforeunload"]);

  await page.getByRole("button", { name: "Insights", exact: true }).click();
  await expect(page.getByText(/^No insights saved/)).toBeVisible();
  // A quick capture does not read the insights again: none can be new.
  let reads = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/signals/insights")) reads += 1;
  });
  await page.getByRole("button", { name: /^Capture a signal/ }).click();
  await other.fill("Third report.");
  await quick.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(quick).toContainText("Captured in the project");
  await quick.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Signals", exact: true }).click();
  await expect(page.getByText("Third report.")).toBeVisible();
  expect(reads).toBe(0);
});

test("text and clicks wait until the page script is ready", async ({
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
  await page.getByRole("link", { name: "Signals", exact: true }).click();
  await expect(page).toHaveURL(/project=/);
  await page.route("**/_next/static/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await route.continue();
  });
  await page.goto(page.url(), { waitUntil: "commit" });
  const text = page.getByRole("textbox", { name: "Text", exact: true });
  const insights = page.getByRole("button", { name: "Insights", exact: true });
  await expect(text).toBeDisabled();
  await expect(insights).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Search", exact: true }),
  ).toBeDisabled();
  await text.fill("Typed early");
  await expect(page.getByText("Loading…")).toHaveCount(0);
  await expect(text).toHaveValue("Typed early");
  await insights.click();
  await expect(insights).toHaveAttribute("aria-pressed", "true");
});
