import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

async function accessible(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
}

async function decide(page: Page, stage: string) {
  await page.getByRole("button", { name: "Change stage" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("New stage").selectOption({ label: stage });
  await dialog.getByLabel("Rationale").fill(`Move to ${stage}.`);
  return dialog;
}

test("owner takes an opportunity from capture to validated", async ({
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

  await page.getByRole("link", { name: "Opportunities" }).click();
  await expect(
    page.getByText("No opportunities in this project"),
  ).toBeVisible();
  await page.getByLabel("New opportunity name").fill("Invoice chasing");
  await page.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Invoice chasing" }),
  ).toBeVisible();
  await expect(page.getByText("Unknown").first()).toBeVisible();

  // A failed first load can be tried again.
  const detail = new URL(page.url()).pathname.replace(
    "/opportunities/",
    "/api/opportunities/",
  );
  await page.route(
    (url) => url.pathname === detail,
    (route) => route.abort(),
    {
      times: 1,
    },
  );
  await page.reload();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(
    page.getByRole("heading", { name: "Invoice chasing" }),
  ).toBeVisible();

  // Leaving with typed text asks; staying keeps it.
  await page.getByRole("button", { name: "Edit record" }).click();
  await page.getByLabel("Problem").fill("Late payments");
  const asked = new Promise<string>((resolve) =>
    page.once("dialog", (dialog) => {
      resolve(dialog.type());
      void dialog.dismiss();
    }),
  );
  await page.getByRole("link", { name: "All opportunities" }).click();
  expect(await asked).toBe("beforeunload");
  await expect(page.getByLabel("Problem")).toHaveValue("Late payments");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Revision 2", { exact: true })).toBeVisible();

  for (const stage of ["Screening", "Researching", "Validating"]) {
    const dialog = await decide(page, stage);
    await dialog.getByRole("button", { name: "Record decision" }).click();
    await expect(page.getByText(`Stage: ${stage}`)).toBeVisible();
  }
  const early = await decide(page, "Validated");
  await expect(
    early.getByRole("button", { name: "Record decision" }),
  ).toBeDisabled();
  await early.getByRole("button", { name: "Cancel" }).click();

  await page.getByRole("tab", { name: "Hypotheses and experiments" }).click();
  await page.getByLabel("New hypothesis").fill("Freelancers will pay.");
  await page.getByRole("button", { name: "Add hypothesis" }).click();
  await page.getByText("New experiment").click();
  await page.getByLabel("Measure").fill("Paid pilots");
  await page.getByLabel("Success threshold").fill("2 pilots");
  await page.getByRole("button", { name: "Add experiment" }).click();
  await page.getByRole("button", { name: "Mark planned" }).click();
  await page.getByRole("button", { name: "Start" }).click();
  await page.getByText("Add observation").click();
  await page.getByLabel("When").fill("2026-01-02");
  await page.getByLabel("What happened").fill("One freelancer paid.");
  await page.getByLabel("Source").fill("Bank statement");
  await page.getByLabel("Kind").selectOption("did");
  await page.getByRole("button", { name: "Record observation" }).click();
  await expect(page.getByText("One freelancer paid.")).toBeVisible();
  await page.getByLabel("Outcome").selectOption("not_met");
  await page.getByRole("button", { name: "Complete" }).click();
  await expect(page.getByText("Outcome: Not met")).toBeVisible();
  await accessible(page);

  const dialog = await decide(page, "Validated");
  await expect(dialog.getByText("One freelancer paid.")).toBeVisible();
  await dialog.getByLabel("I have reviewed this evidence").check();
  await accessible(page);
  await dialog.getByRole("button", { name: "Record decision" }).click();
  await expect(page.getByText("Stage: Validated")).toBeVisible();

  await page.getByRole("tab", { name: "History" }).click();
  await expect(
    page.getByText("Decision: Validating to Validated"),
  ).toBeVisible();

  await page.getByRole("link", { name: "All opportunities" }).click();
  await expect(
    page.getByRole("row", { name: /Invoice chasing Validated/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Board" }).click();
  await expect(
    page
      .getByRole("region", { name: "Validated" })
      .getByRole("link", { name: "Invoice chasing" }),
  ).toBeVisible();
  await accessible(page);

  // The filters stay in the address and survive going back.
  await page
    .getByRole("combobox", { name: /^Stage/ })
    .selectOption("validated");
  await page.getByLabel("Text", { exact: true }).fill("invoice");
  await expect(page).toHaveURL(/[?&]stage=validated&text=invoice(&|$)/);
  await page.getByRole("link", { name: "Invoice chasing" }).click();
  await page.goBack();
  await expect(page.getByRole("combobox", { name: /^Stage/ })).toHaveValue(
    "validated",
  );
  await expect(page.getByLabel("Text", { exact: true })).toHaveValue("invoice");
});

test("forms keep typed text when another tab saved first", async ({
  page,
  slot,
}) => {
  await page.goto(`${slot.origin}/onboarding`);
  const input = page.getByLabel("One-time code");
  const { tracing } = page.context();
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

  await page.goto(`${slot.origin}/opportunities`);
  await page.getByLabel("New opportunity name").fill("Two tabs");
  await page.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Two tabs" })).toBeVisible();
  await page.getByRole("tab", { name: "Hypotheses and experiments" }).click();
  await page.getByLabel("New hypothesis").fill("They pay.");
  // The first answer is lost after the server saved; an edited resend must not
  // add a second one.
  let lost = false;
  await page.route("**/actions?*", async (route) => {
    if (lost) return route.fallback();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  const addHypothesis = page.getByRole("button", { name: "Add hypothesis" });
  await addHypothesis.click();
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await page.getByLabel("New hypothesis").fill("Edited.");
  for (let press = 0; press < 2; press += 1) {
    await addHypothesis.click();
    await expect(page.getByText("Your changes were not saved")).toBeVisible();
    await expect(addHypothesis).toBeEnabled();
  }
  await expect(page.getByLabel("New hypothesis")).toHaveValue("Edited.");
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await page
    .getByRole("button", { name: "Clear and start a new entry" })
    .click();
  await expect(page.getByLabel("New hypothesis")).toHaveValue("");
  await page.getByText("New experiment").click();
  await page.getByLabel("Measure").fill("Paid pilots");
  await page.getByLabel("Success threshold").fill("2 pilots");
  await page.getByRole("button", { name: "Add experiment" }).dblclick();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(page.getByRole("listitem")).toHaveCount(1);

  const other = await page.context().newPage();
  await other.goto(page.url());
  await other.getByRole("tab", { name: "Hypotheses and experiments" }).click();
  const scorePain = async (tab: Page, score: string, reason: string) => {
    await tab.getByRole("tab", { name: "Score" }).click();
    const pain = tab.getByRole("group", { name: /^Pain/ });
    await pain
      .getByRole("combobox", { name: "Score", exact: true })
      .selectOption(score);
    await pain
      .getByRole("textbox", { name: "Reason", exact: true })
      .fill(reason);
  };
  const edit = async (tab: Page, method: string) => {
    await tab.getByRole("tab", { name: "Hypotheses and experiments" }).click();
    const card = tab.getByRole("article");
    await card.getByText("Edit experiment").click();
    await card.getByLabel("Method").fill(method);
  };

  // Both tabs start from the same versions, then the other one saves.
  await edit(page, "Mine");
  await scorePain(page, "3", "My reason");
  await scorePain(other, "9", "Other reason");
  await other.getByRole("button", { name: "Save score" }).click();
  await expect(other.getByText("Version 1,")).toBeVisible();
  await edit(other, "Theirs");
  await other.getByRole("button", { name: "Save experiment" }).click();
  await expect(other.getByRole("definition").getByText("Theirs")).toBeVisible();

  await page.getByRole("button", { name: "Save score" }).click();
  await expect(page.getByText("Version 1 was saved since")).toBeVisible();
  const mine = page.getByRole("group", { name: /^Pain/ });
  await expect(mine.getByLabel("Reason")).toHaveValue("My reason");

  await page.getByRole("tab", { name: "Hypotheses and experiments" }).click();
  const card = page.getByRole("article");
  await expect(card.getByText("This experiment changed")).toBeVisible();
  await expect(card.getByLabel("Method")).toHaveValue("Mine");
  await card.getByRole("button", { name: "Save mine instead" }).click();
  await expect(card.getByRole("definition").getByText("Mine")).toBeVisible();

  await page.goto(`${slot.origin}/opportunities`);
  await other.goto(`${slot.origin}/opportunities`);
  const weights = async (tab: Page, pain: string, reach: string) => {
    await tab.getByText("Scoring weights").click();
    await tab.getByLabel("Pain (%)").fill(pain);
    await tab.getByLabel("Reach (%)").fill(reach);
  };
  await weights(page, "30", "10");
  await weights(other, "20", "20");
  await other.getByRole("button", { name: "Save weights" }).click();
  await expect(other.getByText("Scoring weights (version 2)")).toBeVisible();
  await page.getByRole("button", { name: "Save weights" }).click();
  await expect(page.getByText("Version 2 was saved since")).toBeVisible();
  await expect(page.getByLabel("Pain (%)")).toHaveValue("30");
  await page.getByRole("button", { name: "Save mine instead" }).click();
  await expect(page.getByText("Scoring weights (version 3)")).toBeVisible();
});

test("the score form shows the strategy and keeps typed scores", async ({
  page,
  slot,
}) => {
  await page.goto(`${slot.origin}/onboarding`);
  const input = page.getByLabel("One-time code");
  const { tracing } = page.context();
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

  await page.goto(`${slot.origin}/opportunities`);
  await page
    .getByRole("textbox", { name: "New opportunity name", exact: true })
    .fill("Strategy fit");
  await page.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Strategy fit" }),
  ).toBeVisible();
  const opportunity = page.url();
  await page.getByRole("tab", { name: "Score" }).click();
  const pain = page.getByRole("group", { name: /^Pain/ });
  await pain
    .getByRole("combobox", { name: "Score", exact: true })
    .selectOption("7");
  await pain
    .getByRole("textbox", { name: "Reason", exact: true })
    .fill("Typed first");

  // A failed read is not taken for a missing file.
  const list = (url: URL) => url.pathname === "/api/documents";
  await page.route(list, (route) => route.abort(), { times: 1 });
  const summary = page.getByText("Project strategy", { exact: true });
  await summary.click();
  await expect(page.getByText("The strategy could not be read")).toBeVisible();
  await summary.click();
  await summary.click();
  await expect(
    page.getByText("This project has no brain/strategy.md"),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Create it in Documents" }),
  ).toHaveAttribute("href", /^\/documents\?project=/);
  await expect(
    pain.getByRole("combobox", { name: "Score", exact: true }),
  ).toHaveValue("7");
  await expect(
    pain.getByRole("textbox", { name: "Reason", exact: true }),
  ).toHaveValue("Typed first");

  await page.goto(`${slot.origin}/documents`);
  const editor = page.getByRole("textbox", { name: "Markdown text" });
  await page
    .getByRole("textbox", { name: "New file", exact: true })
    .fill("brain/strategy.md");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  // Typing before the new document is shown would be lost.
  await expect(editor).toBeEditable();
  await expect(editor).toHaveValue("");
  await editor.fill("# Strategy\n\nServe <b>bakeries</b> first.\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("main").getByRole("status").first()).toHaveText(
    "Saved.",
  );

  await page.goto(opportunity);
  await page.getByRole("tab", { name: "Score" }).click();
  await pain
    .getByRole("combobox", { name: "Score", exact: true })
    .selectOption("4");
  await pain
    .getByRole("textbox", { name: "Reason", exact: true })
    .fill("Typed again");
  await summary.click();
  const shown = page.getByRole("region", { name: "Project strategy" });
  // Shown as inert text, not as markup.
  await expect(shown.getByText("Serve <b>bakeries</b> first.")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Edit the strategy" }),
  ).toHaveAttribute("href", /^\/documents\?project=[^&]+&document=/);
  await expect(
    pain.getByRole("combobox", { name: "Score", exact: true }),
  ).toHaveValue("4");
  await expect(
    pain.getByRole("textbox", { name: "Reason", exact: true }),
  ).toHaveValue("Typed again");
  await expect(page.getByText(/used the strategy/i)).toHaveCount(0);
});
