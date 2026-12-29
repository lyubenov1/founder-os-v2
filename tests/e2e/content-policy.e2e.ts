import { expect } from "@playwright/test";
import { test } from "./fixtures.js";

/* The page policy in a real browser, on the built app. */

test("pages run under their policy and refuse injected scripts", async ({
  page,
  slot,
}, info) => {
  test.skip(info.project.name !== "desktop", "No browser layout involved");
  const violations: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy/i.test(message.text()))
      violations.push(message.text());
  });
  await page.goto(`${slot.origin}/onboarding`);
  const { tracing } = page.context();
  await tracing.stopChunk();
  try {
    await page.getByLabel("One-time code").fill(await slot.issueOwnerCode());
  } finally {
    await tracing.startChunk();
  }
  await page.getByLabel("One-time code").press("Enter");
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
  const nonces = new Set<string>();
  const paths = [
    "/",
    "/chat",
    "/documents",
    "/signals",
    "/opportunities",
    "/ventures",
    "/memory",
    "/search",
    "/runs",
    "/approvals",
    "/settings",
    "/no-such-page",
  ];
  for (const path of paths) {
    const response = await page.goto(`${slot.origin}${path}`);
    await page.waitForLoadState("load");
    const policy = response!.headers()["content-security-policy"] ?? "";
    expect(policy, path).toContain("'strict-dynamic'");
    nonces.add(/'nonce-([^']+)'/.exec(policy)?.[1] ?? "");
  }
  expect(nonces.size).toBe(paths.length);
  for (const path of ["/api/no-such-route", "/_next/no-such-file"]) {
    const response = await page.request.get(`${slot.origin}${path}`);
    expect(response.headers()["content-security-policy"], path).toContain(
      "default-src 'none'",
    );
  }
  expect(violations).toEqual([]);

  await page.goto(slot.origin);
  await page.evaluate(() => {
    // How stored markup would arrive: an inline handler and a script element.
    document.body.insertAdjacentHTML(
      "beforeend",
      `<img src="data:," onerror="document.title = 'injected'">`,
    );
  });
  await expect
    .poll(() => violations.some((text) => /inline event handler/i.test(text)))
    .toBe(true);
  await expect(page).toHaveTitle("Overview · FounderOS");
});
