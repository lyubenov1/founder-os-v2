import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";
import { signIn, test } from "./fixtures.js";

test.use({ fixtureProvider: true });

test("owner reviews a chat message into a document and undoes it", async ({
  page,
  slot,
}) => {
  await slot.startWorker();
  await signIn(page, slot);

  await page.goto(`${slot.origin}/chat`);
  await page.getByRole("textbox", { name: "Message" }).fill("fixture:stream");
  await page.getByRole("button", { name: "Send" }).click();
  await page
    .getByRole("link", { name: "Propose as knowledge: reply 2" })
    .click();

  await page.getByLabel("Path").fill("knowledge/learned.md");
  await page.getByLabel("Title").fill("Learned");
  await page.getByRole("button", { name: "Create proposal" }).click();
  await expect(
    page.getByRole("heading", { name: "Review: Learned" }),
  ).toBeVisible();
  await expect(
    page.getByText("This may contain a model’s words"),
  ).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.getByRole("button", { name: "Approve and apply" }).click();
  await expect(page.getByText("Approved and applied.")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByText("Undone.", { exact: true })).toBeVisible();
});
