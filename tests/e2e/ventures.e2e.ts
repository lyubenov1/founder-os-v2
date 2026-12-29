import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

async function accessible(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
}

/** Whether the page can be scrolled sideways. */
const overflow = (page: Page) =>
  page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth - root.clientWidth;
  });

async function signIn(
  page: Page,
  slot: { origin: string; issueOwnerCode: () => Promise<string> },
) {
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

/** Sends a request from the page, as its own scripts do. */
const send = (page: Page, method: string, path: string, body: object) =>
  page.evaluate(
    async ([method, path, body]) => {
      const response = await fetch(path!, {
        method: method!,
        headers: {
          "content-type": "application/json",
          "x-founderos-request": "1",
        },
        body: body!,
      });
      if (!response.ok) throw new Error(await response.text());
    },
    [method, path, JSON.stringify(body)],
  );

/** A synthetic opportunity, taken to validated through the API. */
async function validated(page: Page, name: string) {
  const id = crypto.randomUUID();
  const hypothesisId = crypto.randomUUID();
  const experimentId = crypto.randomUUID();
  const path = `/api/opportunities/${id}/actions`;
  const act = (body: object) => send(page, "POST", path, body);
  const decide = (to: string, expectedDecision: number, extra = {}) =>
    act({ action: "decide", to, expectedDecision, rationale: "x", ...extra });
  await send(page, "POST", "/api/opportunities", {
    id,
    fields: { name, businessModel: "Subscription" },
  });
  await decide("screening", 0);
  await decide("researching", 1);
  await decide("validating", 2);
  await act({ action: "add_hypothesis", id: hypothesisId, statement: "Pay." });
  await act({
    action: "add_experiment",
    id: experimentId,
    fields: {
      hypothesisId,
      type: "interview",
      population: "",
      method: "",
      measure: "Yes answers",
      successThreshold: "3 of 5",
      plannedStart: null,
      plannedEnd: null,
      costCeilingMinor: null,
      currency: null,
    },
  });
  const move = (to: string, expectedRevision: number, extra = {}) =>
    act({
      action: "move_experiment",
      experimentId,
      expectedRevision,
      to,
      ...extra,
    });
  await move("planned", 1);
  await move("running", 2);
  await act({
    action: "observe",
    id: crypto.randomUUID(),
    experimentId,
    observedOn: "2026-01-02",
    what: "Four said yes.",
    source: "Call notes",
    quantity: 4,
    kind: "said",
  });
  await move("completed", 3, { outcome: "met" });
  await decide("validated", 3, { confirmedEvidence: [experimentId] });
  return id;
}

test("owner turns a validated opportunity into a venture and plans it", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  await page.getByRole("link", { name: "Ventures" }).click();
  await expect(page.getByText("This project has no venture yet")).toBeVisible();
  await accessible(page);

  const id = await validated(page, "Invoice chasing");
  await page.goto(`${slot.origin}/opportunities/${id}`);
  await page.getByRole("button", { name: "Change stage" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("New stage").selectOption({ label: "Venture" });
  await expect(dialog.getByText("can no longer change")).toBeVisible();
  // The command palette does not open over the decision.
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(dialog.getByLabel("New stage")).toBeVisible();
  await dialog.getByLabel("Rationale").fill("Four customers wait for it.");
  await accessible(page);
  await dialog.getByRole("button", { name: "Record decision" }).click();
  await expect(page.getByText("Stage: Venture")).toBeVisible();
  // The opportunity stays readable, with its controls off.
  await expect(page.getByRole("button", { name: "Change stage" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "Edit record" }),
  ).toBeDisabled();
  await accessible(page);

  await page.goto(`${slot.origin}/opportunities`);
  await expect(
    page.getByRole("row", { name: /Invoice chasing Venture/ }),
  ).toContainText("No longer changes");
  await page
    .getByRole("combobox", { name: /^Stage/ })
    .selectOption({ label: "Active" });
  await expect(page.getByText("No opportunity matches")).toBeVisible();

  await page.getByRole("link", { name: "Ventures" }).click();
  await page.getByRole("link", { name: "Invoice chasing" }).click();
  await expect(
    page.getByRole("tabpanel", { name: "Record" }).getByText("Subscription"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Edit record" }).click();
  await page.getByLabel("Objective and goals").fill("Ten paying customers");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Revision 2", { exact: true })).toBeVisible();

  // The tabs work with the keyboard.
  await page.getByRole("tab", { name: "Record" }).focus();
  await page.keyboard.press("ArrowRight");
  const plan = page.getByRole("tabpanel", { name: "Tasks and milestones" });
  await expect(plan.getByText("No tasks yet.")).toBeVisible();
  await plan.getByText("New task").click();
  await plan.getByLabel("Task title").fill("Call the first ten");
  await plan.getByLabel("Due date").fill("2026-02-01");
  await plan.getByRole("button", { name: "Add task" }).click();
  const task = plan.getByRole("article", { name: "Call the first ten" });
  await expect(task).toContainText("Due: 2026-02-01");

  // An edit typed before another tab saved is kept, and says so.
  await task.getByText("Edit", { exact: true }).click();
  await task.getByLabel("Notes").fill("Mine");
  // The command palette opens over the edit and leaves it as it was.
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("combobox").fill("vent");
  await expect(
    palette.getByRole("option", { name: "Ventures", selected: true }),
  ).toBeVisible();
  await palette.getByRole("combobox").press("Escape");
  await expect(task.getByLabel("Notes")).toBeFocused();
  await expect(task.getByLabel("Notes")).toHaveValue("Mine");
  // A signal can be captured in the project of a venture, beside the edit.
  const address = page.url();
  await page.getByRole("button", { name: /^Capture a signal/ }).click();
  const capture = page.getByRole("dialog", { name: "Capture a signal" });
  await capture
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("A customer asks for reminders.");
  await accessible(page);
  await capture.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(capture).toContainText("Captured in the project");
  await capture.getByRole("button", { name: "Close" }).click();
  expect(page.url()).toBe(address);
  await expect(task.getByLabel("Notes")).toHaveValue("Mine");
  const other = await page.context().newPage();
  await other.goto(page.url());
  await other.getByRole("tab", { name: "Tasks and milestones" }).click();
  await other
    .getByLabel("Status of Call the first ten")
    .selectOption({ label: "Done" });
  await expect(other.getByText("Saved.", { exact: true })).toBeVisible();
  await task.getByRole("button", { name: "Save", exact: true }).click();
  await expect(task.getByText("This changed since you started")).toBeVisible();
  await expect(task.getByLabel("Notes")).toHaveValue("Mine");
  await task.getByRole("button", { name: "Save mine instead" }).click();
  await expect(task.locator("p.signal-text")).toHaveText("Mine");
  await expect(page.getByLabel("Status of Call the first ten")).toHaveValue(
    "done",
  );

  await plan.getByText("New milestone").click();
  await plan.getByLabel("Milestone title").fill("First sale");
  await plan.getByRole("button", { name: "Add milestone" }).click();
  await expect(plan.getByRole("article", { name: "First sale" })).toContainText(
    "Target: no date.",
  );
  await accessible(page);

  await page.getByRole("tab", { name: "Decisions" }).click();
  const decisions = page.getByRole("tabpanel", { name: "Decisions" });
  await decisions.getByLabel("Decided on").fill("2026-01-05");
  await decisions
    .getByRole("textbox", { name: "Decision", exact: true })
    .fill("Sell yearly plans");
  await decisions.getByLabel("Rationale").fill("Fewer invoices.");
  await decisions.getByRole("button", { name: "Record decision" }).click();
  await expect(
    decisions.getByText("Decision: Sell yearly plans"),
  ).toBeVisible();

  await page.getByRole("tab", { name: "Origin" }).click();
  await expect(
    page.getByText("Rationale: Four customers wait for it."),
  ).toBeVisible();
  await page.getByText("Interview: Pay. (completed, Met)").click();
  await expect(page.getByText("Four said yes.")).toBeVisible();
  await accessible(page);

  await page.getByRole("tab", { name: "Metrics" }).click();
  const metrics = page.getByRole("tabpanel", { name: "Metrics" });
  await metrics.getByText("New metric").click();
  await metrics.getByLabel("Metric name").fill("Revenue");
  await metrics.getByLabel("Currency (three letters").fill("eur");
  await metrics.getByRole("button", { name: "Add metric" }).click();
  const card = metrics.getByRole("article", { name: "Revenue" });
  await expect(card).toContainText("No values recorded yet.");
  await card.getByText("Add a value").click();
  const record = async (kind: string, amount: string) => {
    await card.getByLabel("Period start").fill("2026-01-01");
    await card.getByLabel("Period end").fill("2026-01-31");
    await card.getByLabel("Actual or forecast").selectOption(kind);
    await card.getByLabel("Amount in EUR").last().fill(amount);
    await card.getByLabel("Source").last().fill("Bank");
    await card.getByRole("button", { name: "Record value" }).click();
  };
  const cell = (index: number) => card.getByRole("cell").nth(index);
  await record("actual", "1200.50");
  await expect(cell(0)).toContainText("1,200.50 EUR");
  await expect(cell(1)).toHaveText("Not recorded");
  await expect(cell(2)).toHaveText("Needs both values");
  await record("forecast", "1000");
  await expect(cell(2)).toHaveText("200.50 EUR");
  await cell(0).getByText("Correct", { exact: true }).click();
  const correctInOther = async (amount: string, source: string) => {
    await other.reload();
    await other.getByRole("tab", { name: "Metrics" }).click();
    const theirs = other.getByRole("cell").first();
    await theirs.getByText("Correct", { exact: true }).click();
    await theirs.getByLabel("Amount in EUR").fill(amount);
    await theirs.getByLabel("Source").fill(source);
    await theirs.getByRole("button", { name: "Save", exact: true }).click();
    await expect(theirs).toContainText(`Source: ${source}.`);
  };
  // An untouched form follows a correction from another tab.
  const amount = cell(0).getByLabel("Amount in EUR");
  await expect(amount).toHaveValue("1200.5");
  await correctInOther("1300", "Invoice");
  await record("forecast", "1");
  await expect(cell(0)).toContainText("1,300.00 EUR");
  await expect(amount).toHaveValue("1300");
  await expect(cell(0).getByLabel("Source")).toHaveValue("Invoice");
  // Typed text is kept, and saving it over a newer value says so.
  await amount.fill("");
  await correctInOther("1400", "Audit");
  await cell(0).getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    cell(0).getByText("This changed since you started"),
  ).toBeVisible();
  await expect(cell(0)).toContainText("1,400.00 EUR");
  await expect(amount).toHaveValue("");
  await cell(0).getByRole("button", { name: "Save mine instead" }).click();
  await expect(cell(0)).toContainText("Unknown");
  await expect(cell(2)).toHaveText("Needs both values");
  await cell(0).getByText("Earlier values (3)").click();
  await expect(cell(0)).toContainText("1,200.50 EUR");
  await accessible(page);

  const download = page.waitForEvent("download");
  await metrics.getByRole("link", { name: "Export current values" }).click();
  const chunks: Buffer[] = [];
  for await (const chunk of await (await download).createReadStream()) {
    chunks.push(chunk as Buffer);
  }
  const exported = Buffer.concat(chunks);
  const choose = (buffer: Buffer) =>
    metrics
      .getByLabel("Import values from a CSV file")
      .setInputFiles({ name: "values.csv", mimeType: "text/csv", buffer });
  const importButton = metrics.getByRole("button", {
    name: "Import values",
    exact: true,
  });
  await choose(exported);
  // Emptied, so that the browser reports the same file when chosen again.
  await expect(metrics.getByLabel("Import values from a CSV file")).toHaveValue(
    "",
  );
  await expect(metrics.getByText("Every row is recorded")).toBeVisible();
  await expect(importButton).toBeDisabled();
  const added = "Revenue,EUR,2026-02-01,2026-02-28,actual,3,Bank\r\n";
  // The export has one more column, the time of recording.
  const otherUnit = added.replace("EUR", "USD").replace("Bank", "Bank,");
  await choose(Buffer.concat([exported, Buffer.from(otherUnit)]));
  await expect(metrics.getByText("Line 4:")).toContainText("The unit is not");
  await expect(importButton).toBeDisabled();
  await accessible(page);
  await choose(Buffer.from([0xff, 0xfe, 0x41]));
  await expect(metrics.getByText("could not be read as UTF-8")).toBeVisible();
  const header = "metric,unit,period_start,period_end,kind,amount,source\r\n";
  await choose(Buffer.from(header + added));
  await importButton.click();
  await expect(page.getByText("Values imported: 1.")).toBeVisible();
  await expect(card.getByRole("row", { name: /2026-02-01/ })).toContainText(
    "3.00 EUR",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await overflow(page)).toBe(0);
});
