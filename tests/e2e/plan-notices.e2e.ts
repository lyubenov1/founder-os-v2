import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";
import { signIn, test } from "./fixtures.js";

// Plan sign-in is configured with an empty plan folder; nothing signs in and
// no request leaves this computer.
test.use({ fixtureProvider: true, planDir: true });

test("Settings shows the privacy notice before plan sign-in starts", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);

  await page.goto(`${slot.origin}/settings`);
  const notice = page.getByRole("region", { name: "Privacy notice" });
  await expect(notice).toContainText("account ID, name and email address");
  await expect(notice).toContainText("FounderOS cannot delete");
  await expect(notice).toContainText("Live chat is off, so no messages");
  // Under the h4 "ChatGPT plan connection", after the provider's h3.
  await expect(
    page.getByRole("heading", { name: "ChatGPT plan connection", level: 4 }),
  ).toBeVisible();
  await expect(
    notice.getByRole("heading", { name: "Privacy notice", level: 5 }),
  ).toBeVisible();
  const connect = page.getByRole("link", { name: "Continue with ChatGPT" });
  await expect(connect).toBeVisible();
  // The notice comes first, on the page the server renders.
  const order = await notice.evaluate(
    (element, link) => element.compareDocumentPosition(link),
    await connect.elementHandle(),
  );
  // 4 is DOCUMENT_POSITION_FOLLOWING.
  expect(order & 4).toBe(4);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // The message after a sign-in that granted plan usage.
  await page.goto(`${slot.origin}/settings?codexPlan=connected`);
  const status = page.getByRole("status").filter({ hasText: "plan connected" });
  await expect(status).toContainText("using your ChatGPT plan");
  await expect(status).toContainText("Live chat is off, so nothing uses");
  await expect(
    status.getByRole("link", { name: "Manage usage" }),
  ).toHaveAttribute("href", "https://chatgpt.com/settings/usage");

  // Live chat is off, so the composer does not claim the plan is used.
  await page.goto(`${slot.origin}/chat`);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await expect(page.getByText("Using ChatGPT plan")).toHaveCount(0);
});
