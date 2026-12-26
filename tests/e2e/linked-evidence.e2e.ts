import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

async function accessible(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
}

test("owner goes from a captured signal to an active opportunity", async ({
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
  const card = (title: string) =>
    page.locator(".activity-card").filter({ hasText: title });
  await expect(card("Captured signals")).toContainText("0Nothing captured yet");
  await expect(card("Active opportunities")).toContainText("0None active");

  await page.getByRole("link", { name: "Signals", exact: true }).click();
  const capture = page.getByRole("button", { name: "Capture", exact: true });
  await expect(capture).toBeEnabled();
  await page
    .getByLabel("Text", { exact: true })
    .fill("Invoices are paid late.");
  await page.getByLabel("Title (optional)").fill("Late invoices");
  await capture.click();
  await expect(
    page.getByRole("heading", { name: "Late invoices" }),
  ).toBeVisible();
  const signalUrl = page.url();
  await page
    .getByLabel("Insight", { exact: true })
    .fill("Chasing payment costs time");
  await page.getByLabel("What it implies").fill("Automate the reminders.");
  await page.getByRole("button", { name: "Save insight" }).click();

  const insight = page.getByRole("region", { name: "Insights" });
  // The first answer is lost after the server saved; the edited retry must not
  // be taken for it.
  let lost = false;
  await page.route("**/api/opportunities/links?*", async (route) => {
    if (lost || route.request().method() !== "POST") return route.fallback();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await insight.getByRole("button", { name: "Create opportunity" }).click();
  await expect(page.getByLabel("Opportunity name")).toHaveValue(
    "Chasing payment costs time",
  );
  await page.getByLabel("Opportunity name").fill("Payment reminders");
  await accessible(page);
  const create = page.getByRole("button", { name: "Create", exact: true });
  await create.click();
  await expect(page.getByText("could not complete the request")).toBeVisible();
  await page.getByLabel("Opportunity name").fill("Edited reminders");
  await create.click();
  await expect(page.getByText("Your changes were not saved")).toBeVisible();
  await expect(page.getByLabel("Opportunity name")).toHaveValue(
    "Edited reminders",
  );
  await expect(
    page.getByRole("link", { name: "Open the saved opportunity" }),
  ).toBeVisible();
  // With the saved content again, the retry opens that one record.
  await page.getByLabel("Opportunity name").fill("Payment reminders");
  await create.click();
  await expect(
    page.getByRole("heading", { name: "Payment reminders" }),
  ).toBeVisible();

  // The signal names what is linked through its insight.
  const opportunityUrl = page.url();
  await page.goto(signalUrl);
  const original = page.getByRole("region", { name: "Original" });
  await expect(
    original.getByText("No opportunity is linked to this signal itself."),
  ).toBeVisible();
  await expect(
    original.getByRole("link", { name: "Payment reminders" }),
  ).toBeVisible();
  await page.goto(opportunityUrl);

  await page.getByRole("tab", { name: "Evidence" }).click();
  const evidence = page.getByRole("region", { name: "Evidence" });
  await expect(evidence.getByText("Verdict: not assessed")).toBeVisible();
  await expect(evidence.getByText("Unsupported")).toBeVisible();
  await accessible(page);
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByText("Linked (supports): Insight")).toBeVisible();
  // Saved in the same moment, the record comes before its link.
  const history = page.getByRole("region", { name: "History" });
  await expect(history.getByRole("listitem").first()).toContainText(
    "Record revision 1",
  );
  await page.getByRole("tab", { name: "Evidence" }).click();
  await evidence.getByRole("button", { name: /^Remove link to/ }).click();
  await expect(evidence.getByText("Nothing is linked yet.")).toBeVisible();
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByText("Removed the link: Insight")).toBeVisible();

  await page.getByRole("link", { name: "Overview" }).click();
  await expect(card("Captured signals")).toContainText("1");
  await expect(card("Active opportunities")).toContainText("1");
  await expect(page.getByText("· not assessed")).toBeVisible();
  await accessible(page);
  await page.getByLabel("Project").selectOption({ index: 1 });
  await expect(page).toHaveURL(/\?project=/);
  await card("Active opportunities").getByRole("link").click();
  await expect(
    page.getByRole("link", { name: "Payment reminders" }),
  ).toBeVisible();

  await page.goto(slot.origin);
  await card("Active runs")
    .getByRole("link", { name: "View active runs" })
    .click();
  await expect(page).toHaveURL(/\/runs\?state=active&project=/);
  await expect(page.getByLabel("State")).toHaveValue("active");

  // An unknown project is not silently counted as some other selection.
  await page.goto(
    `${slot.origin}/?project=00000000-0000-4000-8000-000000000000`,
  );
  await expect(page).toHaveURL(`${slot.origin}/`);
  await expect(page.getByLabel("Project")).toHaveValue("");
});
