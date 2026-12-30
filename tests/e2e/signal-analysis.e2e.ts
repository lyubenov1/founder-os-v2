import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { signIn, test } from "./fixtures.js";

/* The replies are scripts of the test provider; no model is involved. */

test.use({ fixtureProvider: true });

async function capture(page: Page, title: string, text: string) {
  await page.getByRole("link", { name: "Signals", exact: true }).click();
  const button = page.getByRole("button", { name: "Capture", exact: true });
  await expect(button).toBeEnabled();
  await page.getByRole("textbox", { name: "Text", exact: true }).fill(text);
  await page.getByLabel("Title (optional)").fill(title);
  await button.click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
}

test("owner reviews a drafted analysis and saves parts of it", async ({
  page,
  slot,
}) => {
  slot.startWorker();
  await signIn(page, slot);

  await capture(
    page,
    "Growth post",
    "We doubled revenue in a week. Join the course. fixture:analysis-good",
  );
  const panel = page.getByRole("region", { name: "Analysis" });
  const message = page.locator(".documents > .form-message");
  await expect(panel).toContainText(
    "Nothing is checked against outside sources",
  );
  // What will be sent can be read first.
  await panel.getByText(/^The request: /).click();
  await expect(panel.getByLabel("The request")).toContainText(
    "We doubled revenue in a week.",
  );
  await panel.getByRole("button", { name: "Send for analysis" }).click();
  await expect(panel.getByText("The draft is ready.")).toBeVisible({
    timeout: 20_000,
  });
  await expect(panel).toContainText("scripted test reply");
  await expect(panel).toContainText("The quote was left out.");
  await expect(panel).toContainText("Shown only, not saved anywhere");
  const claims = page.getByRole("region", { name: "Claims", exact: true });
  await expect(claims).toContainText("No claims yet.");

  // A claim, edited first.
  const edit = (name: string) =>
    panel.getByRole("button", { name: `Edit and save: ${name}` });
  await edit("Revenue doubled in a week").click();
  await expect(panel.getByLabel("Check status")).toHaveCount(0);
  await panel.getByLabel("Statement").fill("Revenue doubled, they say");
  // Another signal can be captured meanwhile; the draft and the edit stay.
  await page.getByRole("button", { name: /^Capture a signal/ }).click();
  const quick = page.getByRole("dialog", { name: "Capture a signal" });
  await quick
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("Another post.");
  await quick.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(quick).toContainText("Captured in the project");
  await quick.getByRole("button", { name: "Close" }).click();
  await expect(panel.getByText("The draft is ready.")).toBeVisible();
  await expect(panel.getByLabel("Statement")).toHaveValue(
    "Revenue doubled, they say",
  );
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
  await panel.getByRole("button", { name: "Save claim" }).click();
  await expect(message).toHaveText("Claim saved from the draft.");
  await expect(claims).toContainText("Revenue doubled, they say");
  await expect(claims).toContainText("fact · unverified");
  await expect(claims).toContainText(
    "May contain a model’s words. Accepted from an analysis.",
  );

  // The same claim again becomes its next version.
  await edit("Revenue doubled in a week").click();
  await panel.getByRole("button", { name: "Save as a new version" }).click();
  await expect(message).toContainText("Saved as a new version.");
  await expect(claims.getByText("Earlier versions")).toBeVisible();

  await edit("drafted assessment").click();
  await panel.getByRole("button", { name: "Save assessment" }).click();
  await expect(message).toHaveText("Assessment saved from the draft.");
  await expect(
    page.getByText("Weighted score 2 of 10, over 30% of the weight."),
  ).toBeVisible();

  await edit("Treat the post as marketing").click();
  await expect(
    panel.getByRole("checkbox", { name: "Revenue doubled in a week" }),
  ).toBeChecked();
  await panel.getByRole("button", { name: "Save insight" }).click();
  await expect(message).toHaveText("Insight saved from the draft.");

  // What is started from the insight keeps the label, also with other words.
  const signalPage = page.url();
  await page
    .getByRole("region", { name: "Insights", exact: true })
    .getByRole("button", { name: "Create opportunity" })
    .click();
  await page.getByLabel("Opportunity name").fill("Sell honest courses");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Sell honest courses" }),
  ).toBeVisible();
  const origin = page.getByText(
    "May contain a model’s words. From a captured signal, not verified. It goes back to an insight of this signal.",
  );
  await expect(origin).toBeVisible();
  await page.getByRole("tab", { name: "Evidence" }).click();
  await expect(
    page.getByText(
      "Labels of the insight: may contain a model’s words; from a captured signal, not verified.",
      {
        exact: true,
      },
    ),
  ).toBeVisible();
  await page.getByRole("link", { name: "All opportunities" }).click();
  await expect(
    page.getByRole("rowheader", { name: /Sell honest courses/ }),
  ).toContainText("May contain a model’s words.");
  await page.getByRole("link", { name: "Sell honest courses" }).click();
  await origin.getByRole("link").click();
  await expect(page).toHaveURL(signalPage);
  await expect(
    page.getByText(
      "Sell honest courses (supports; may contain a model’s words; from a captured signal, not verified)",
    ),
  ).toBeVisible();
  await page.getByRole("link", { name: "Search", exact: true }).click();
  for (const [words, record] of [
    ["honest courses", "Opportunity: Sell honest courses"],
    ["marketing", "Insight: Treat the post as marketing"],
  ] as const) {
    await page
      .getByRole("searchbox", { name: "Words", exact: true })
      .fill(words);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      page
        .getByRole("region", { name: "Records" })
        .getByRole("listitem")
        .filter({ hasText: record }),
    ).toContainText(
      "May contain a model’s words.From a captured signal, not verified.",
    );
  }
  await page.goto(signalPage);

  await page
    .getByRole("link", {
      name: "Propose as knowledge: Treat the post as marketing",
    })
    .click();
  await expect(
    page.getByText("This may contain a model’s words, unverified."),
  ).toBeVisible();
});

test("a reply that is not in the asked form gives no draft", async ({
  page,
  slot,
}) => {
  slot.startWorker();
  await signIn(page, slot);
  await capture(page, "Odd post", "Some words. fixture:analysis-malformed");
  const panel = page.getByRole("region", { name: "Analysis" });
  const sendButton = panel.getByRole("button", { name: "Send for analysis" });

  // Unreadable settings: nothing can be sent until they load.
  await expect(sendButton).toBeEnabled();
  await page.route("**/api/context?*", (route) => route.abort());
  await page.reload();
  await expect(panel.getByText(/^Context: Could not reach/)).toBeVisible();
  await expect(sendButton).toBeDisabled();
  await page.unroute("**/api/context?*");
  await panel.getByRole("button", { name: "Load the context again" }).click();
  await expect(sendButton).toBeEnabled();

  // The answer to a started request is lost, and the next one differs.
  let sent = 0;
  await page.route("**/analyses?*", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    sent += 1;
    if (sent === 1) {
      await route.fetch();
      return route.abort();
    }
    const body = route.request().postDataJSON() as { context: object };
    return route.continue({
      postData: {
        ...body,
        context: {
          ...body.context,
          documents: ["11111111-1111-4111-8111-111111111111"],
        },
      },
    });
  });
  await sendButton.click();
  await expect(panel.getByText(/^Could not reach/)).toBeVisible();
  await sendButton.click();
  await expect(
    panel.getByText(/^An earlier request was already started/),
  ).toBeVisible();
  await page.unroute("**/analyses?*");
  await expect(
    panel.getByText("The reply is incomplete or not in the expected form"),
  ).toBeVisible({ timeout: 20_000 });
  await expect(
    panel.getByRole("button", { name: /^Edit and save/ }),
  ).toHaveCount(0);
  await panel.getByRole("link", { name: /^Open the chat/ }).click();
  await expect(
    page.getByRole("paragraph").filter({ hasText: "Scripted test reply" }),
  ).toBeVisible();

  // Too long to send: said with its size, before anything is sent.
  await capture(page, "Long post", `Long. ${'"'.repeat(150_000)}`);
  await expect(panel.getByText(/too long by [\d,.]+ characters/)).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Send for analysis" }),
  ).toBeDisabled();
});
