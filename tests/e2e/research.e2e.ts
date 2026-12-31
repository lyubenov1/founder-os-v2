import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { signIn, test } from "./fixtures.js";

/*
 * The whole path of web research with a scripted provider: nothing is searched
 * here, and every reply says that it is a scripted test reply.
 */

test.use({ fixtureProvider: true });

const accessible = async (page: Page) =>
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

async function ask(page: Page, text: string, research: boolean) {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  const option = page.getByRole("checkbox", { name: "Research on the web" });
  if (research) await option.check();
  const request = page.waitForRequest(
    (one) => one.url().includes("/turns") && one.method() === "POST",
  );
  await page.getByRole("button", { name: "Send" }).click();
  return (await request).postDataJSON() as {
    research?: boolean;
    context: { automatic?: boolean };
  };
}

test("owner researches in a new project, and a later conversation uses it", async ({
  page,
  slot,
}) => {
  slot.startWorker();
  await signIn(page, slot);

  // The owner's preferences come along into a new project.
  await page.goto(`${slot.origin}/documents`);
  await page.getByLabel("New file").fill("brain/strategy.md");
  await page.getByRole("button", { name: "Start" }).click();
  await page
    .getByRole("textbox", { name: "Markdown text" })
    .fill("# Strategy\n\nStay small.\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/^Saved/).first()).toBeVisible();

  await page.goto(`${slot.origin}/chat`);
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByLabel("Project name").fill("Idea");
  await expect(
    page.getByRole("checkbox", { name: "Start with my profile" }),
  ).toBeChecked();
  await accessible(page);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByText("Context: 1 document")).toBeVisible();
  const project = new URL(page.url()).searchParams.get("project")!;

  // Research is off until the owner allows it.
  const option = page.getByRole("checkbox", { name: "Research on the web" });
  await expect(option).toHaveCount(0);
  await page.goto(`${slot.origin}/documents?project=${project}`);
  const panel = page.getByRole("region", { name: "Chat context" });
  await expect(
    panel.getByRole("checkbox", { name: "Use the owner profile" }),
  ).toBeChecked();
  const allow = panel.getByRole("checkbox", { name: "Allow web research" });
  await expect(allow).not.toBeChecked();
  await allow.click();
  await expect(allow).toBeChecked();
  await expect(panel.getByText("Context settings saved.")).toBeVisible();

  await page.goto(`${slot.origin}/chat?project=${project}`);
  await expect(option).not.toBeChecked();
  const first = await ask(page, "Is this idea worth it?", true);
  expect(first).toMatchObject({ research: true, context: { automatic: true } });
  await expect(
    page
      .getByRole("article")
      .getByText("Scripted test reply: investigate the idea"),
  ).toBeVisible();
  // Only the address that the search returned is a link.
  await expect(page.getByRole("link", { name: "[1]" }).first()).toHaveAttribute(
    "href",
    "https://source.invalid/report",
  );
  await page.getByText(/^Tool activity/).click();
  await expect(
    page.getByText("Searched: scripted test query").first(),
  ).toBeVisible();
  // The choice is for one message only.
  await expect(option).not.toBeChecked();
  await expect(page.getByText("Saved in this project’s")).toBeVisible();
  await accessible(page);

  // The saved document is readable and cannot be marked.
  await page
    .getByRole("link", { name: "research assessment" })
    .click({ timeout: 30_000 });
  await expect(
    page.getByText("Written by the app after web research.").first(),
  ).toBeVisible();
  await expect(
    page.getByLabel(/^Research assessment .*kept by the app/),
  ).toBeDisabled();

  // Another conversation gets it without any choice.
  await page.goto(`${slot.origin}/chat?project=${project}`);
  await ask(page, "fixture:stream", false);
  await page.getByText("Context used").click();
  await expect(
    page.getByText("added by the app: this project's research"),
  ).toBeVisible();

  // The owner can leave it to their own choices for one message.
  await page.goto(`${slot.origin}/chat?project=${project}`);
  await page.getByText(/^Context: 1 document/).click();
  await page.getByRole("checkbox", { name: "Also add this project" }).uncheck();
  const only = await ask(page, "fixture:markdown", false);
  expect(only.context.automatic).toBeUndefined();
});

test("an update of a research document the owner changed waits for review", async ({
  page,
  slot,
}) => {
  slot.startWorker();
  await signIn(page, slot);
  await page.goto(`${slot.origin}/documents`);
  const panel = page.getByRole("region", { name: "Chat context" });
  await panel.getByRole("checkbox", { name: "Allow web research" }).click();
  await expect(panel.getByText("Context settings saved.")).toBeVisible();
  await page.goto(`${slot.origin}/chat`);
  // The page reads the first save just before the app approves it.
  let early = 0;
  await page.route(/\/api\/branches\/[^/?]+(\?|$)/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as {
      runs?: { saved?: { state: string; documentId: string | null } | null }[];
    };
    for (const run of body.runs ?? [])
      if (run.saved?.state === "applied" && early < 2) {
        early += 1;
        run.saved = { ...run.saved, state: "proposed", documentId: null };
      }
    return route.fulfill({ response, json: body });
  });
  await ask(page, "Is this idea worth it?", true);
  const link = page.getByRole("link", { name: "research assessment" });
  await expect(link).toBeVisible({ timeout: 30_000 });
  expect(early).toBe(2);
  await page.unrouteAll({ behavior: "wait" });
  await link.click();
  const text = page.getByRole("textbox", { name: "Markdown text" });
  await text.fill(`${await text.inputValue()}\nMy own note.\n`);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/^Saved/).first()).toBeVisible();

  await page.goto(`${slot.origin}/chat`);
  await ask(page, "What has changed?", true);
  await expect(page.getByText("Not saved over your edits")).toBeVisible();
  await page
    .getByText("Not saved over your edits")
    .getByRole("link", { name: "Memory" })
    .click();
  await page
    .getByRole("listitem")
    .filter({ hasText: "Proposed" })
    .getByRole("button")
    .click();
  await expect(
    page.getByText("You changed the research document"),
  ).toBeVisible();
  await expect(page.getByLabel("Before")).toContainText("My own note.");
  await expect(page.getByLabel("After")).toContainText("What changed");
  await accessible(page);
});
