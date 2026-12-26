import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

async function scan(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  // Report rules and selectors, omitting snippets of page content.
  expect(
    violations.map(({ id, nodes }) => ({
      id,
      targets: nodes.map(({ target }) => target),
    })),
  ).toEqual([]);
}

test("owner can use the empty workspace without a provider", async ({
  page,
  slot,
}, info) => {
  const dashboard = page.getByRole("heading", { name: "Founder dashboard" });
  const signIn = page.getByRole("heading", {
    name: "Sign in to your workspace",
  });
  const onboarding = page.getByRole("heading", {
    name: "Set up your workspace",
  });
  const runtime = page.getByRole("region", { name: "Local runtime" });
  const workerStatus = runtime.getByRole("status");

  async function refreshUntil(status: string, timeout = 32_000) {
    await expect(async () => {
      await runtime.getByRole("button", { name: "Refresh status" }).click();
      await expect(workerStatus).toContainText(status, { timeout: 1_000 });
    }).toPass({ timeout, intervals: [250, 500, 1_000] });
  }

  // A press or click before the page hydrates does nothing: React has not
  // attached its root listener yet, and no request is sent. Retry the
  // interaction until its request actually goes out, then never repeat it:
  // the app guards an in-flight save, and the desktop onboarding case mocks
  // only the first save request, so a press after that save settles would
  // submit for real. One watcher stays open across all attempts (a click
  // can spend seconds becoming actionable, so a per-attempt watcher could
  // expire before its click even dispatches), and it is checked before
  // every retry.
  async function actUntilRequest(
    act: () => Promise<void>,
    url: string,
    method: string,
  ) {
    let sent = false;
    const watcher = page
      .waitForRequest(
        (request) => request.url() === url && request.method() === method,
        { timeout: 30_000 },
      )
      .then(
        () => {
          sent = true;
        },
        () => undefined,
      );
    const deadline = Date.now() + 30_000;
    while (!sent && Date.now() < deadline) {
      await act();
      // The dispatched request may need a moment to be observed; give the
      // watcher a bounded grace period before acting again.
      await expect
        .poll(() => sent, { timeout: 5_000 })
        .toBe(true)
        .catch(() => undefined);
    }
    await watcher;
    if (!sent)
      throw new Error(
        `Expected ${method} ${url} to be sent, but no attempt produced it.`,
      );
  }

  const pressEnterUntilRequest = (url: string, method: string) =>
    actUntilRequest(() => page.keyboard.press("Enter"), url, method);

  const clickUntilRequest = (locator: Locator, url: string, method: string) =>
    actUntilRequest(() => locator.click(), url, method);

  await test.step("Sign in through the owner form", async () => {
    await page.goto(`${slot.origin}/settings`);
    await expect(signIn).toBeVisible();
    await expect(page.getByRole("heading", { name: "Providers" })).toHaveCount(
      0,
    );
    await page.goto(`${slot.origin}/onboarding`);
    await expect(signIn).toBeVisible();
    await expect(onboarding).toHaveCount(0);
    await page.goto(`${slot.origin}/settings`);
    await scan(page);
    const code = await slot.issueOwnerCode();
    const input = page.getByLabel("One-time code");
    // Enter cannot be retried here: before hydration nothing prevents the
    // form's native submit, which the JSON sign-in route rejects and
    // navigates away. Network idle is not proof of hydration either, so
    // wait for the component's own post-mount signal (its effect runs only
    // once the submit handler is attached) before filling or pressing.
    await expect(page.locator("form")).toHaveAttribute("data-hydrated", "true");
    const { tracing } = page.context();
    // Discard the pre-sign-in chunk and keep the code out of the raw trace too.
    await tracing.stopChunk();
    try {
      await input.fill(code);
    } catch {
      throw new Error("Could not fill the one-time owner code.");
    } finally {
      await tracing.startChunk();
    }
    await input.press("Enter");
    await expect(onboarding).toBeVisible();
  });

  await test.step("Review onboarding and continue without connecting a provider", async () => {
    const main = page.getByRole("main");
    const providers = main.getByRole("region", {
      name: "Inference and providers",
    });
    await expect(
      main.getByText(await slot.workspaceLocation(), { exact: true }),
    ).toBeVisible();
    await expect(
      providers.getByText("Not configured", { exact: true }),
    ).toHaveCount(2);
    await scan(page);
    const theme = page.getByLabel("Color theme");
    // The select is React-controlled, so choosing before hydration is undone
    // when React takes over. Re-select until the theme actually sticks.
    async function selectTheme(value: "light" | "dark") {
      await expect(async () => {
        await theme.selectOption(value);
        await expect(page.locator("html")).toHaveAttribute(
          "data-theme",
          value,
          {
            timeout: 2_000,
          },
        );
      }).toPass({ timeout: 30_000 });
    }

    await selectTheme("light");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await scan(page);
    await selectTheme("dark");

    await main
      .getByRole("link", { name: "View provider connection requirements" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Providers" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Continue onboarding" }).click();
    await expect(onboarding).toBeVisible();
    // Tab skips the button until the page script is ready.
    const finish = main.getByRole("button", { name: "Finish setup" });
    await expect(finish).toBeEnabled();
    await expect(
      main.getByRole("button", { name: "Add preferences" }),
    ).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("link", { name: "Skip to content" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(main).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      main.getByRole("link", { name: "View provider connection requirements" }),
    ).toBeFocused();
    for (const stop of [
      main.getByLabel("brain/strategy.md"),
      main.getByLabel("brain/configuration.md"),
      main.getByRole("button", { name: "Add preferences" }),
      finish,
    ]) {
      await page.keyboard.press("Tab");
      await expect(stop).toBeFocused();
    }

    const onboardingEndpoint = `${slot.origin}/api/onboarding`;
    if (info.project.name === "desktop") {
      await page.route(
        onboardingEndpoint,
        (route) => route.fulfill({ status: 503 }),
        {
          times: 1,
        },
      );
      await pressEnterUntilRequest(onboardingEndpoint, "PUT");
      await expect(main.getByText("Could not save your choice")).toBeVisible();
      await expect(finish).toBeFocused();
      await pressEnterUntilRequest(onboardingEndpoint, "PUT");
    } else {
      await page.keyboard.press("Tab");
      await expect(
        main.getByRole("button", { name: "Skip for now" }),
      ).toBeFocused();
      await pressEnterUntilRequest(onboardingEndpoint, "PUT");
    }
    await expect(dashboard).toBeVisible();
    await expect(onboarding).toHaveCount(0);
  });

  await test.step("Check the empty Overview and its keyboard navigation", async () => {
    const activity = page.getByRole("region", { name: "Workspace activity" });
    // Active runs come from the database.
    await expect(
      activity.locator(".activity-card").filter({ hasText: "Active runs" }),
    ).toContainText("Active runs0No runs are in progress.");
    await expect(workerStatus).toContainText("No heartbeat");
    await expect(
      page.getByText("Provider status is shown in Settings"),
    ).toBeVisible();
    await expect(page.getByLabel("Quick prompt")).toBeDisabled();
    await expect(
      page.getByText(
        "This box does not send anything. Chat is on the AI Chat page.",
      ),
    ).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("link", { name: "Skip to content" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();
    await scan(page);
  });

  await test.step("Observe real worker start, stop and stale heartbeat", async () => {
    await slot.startWorker();
    await refreshUntil("Running");
    await slot.stopWorker("SIGTERM");
    await refreshUntil("Stopped");
    await slot.startWorker();
    await refreshUntil("Running");
    await slot.stopWorker("SIGKILL");
    // pg-boss expires the killed worker after missed beats. Allow margin on CI.
    await refreshUntil("Heartbeat stale", 60_000);
  });

  await test.step("Inspect provider settings with no configuration", async () => {
    await page.getByRole("link", { name: "View provider settings" }).click();
    await expect(
      page.getByRole("heading", { name: "Providers" }),
    ).toBeVisible();
    for (const name of ["Codex App Server", "Claude Code"]) {
      const provider = page.getByRole("article", { name });
      await expect(
        provider.getByText("Not configured", { exact: true }),
      ).toBeVisible();
      await expect(
        provider.getByText("Not checked", { exact: true }),
      ).toBeVisible();
      await expect(
        provider.getByText("None selected", { exact: true }),
      ).toBeVisible();
    }
    // With no provider configured, Codex still declares Available (a
    // support fact), and the requirements copy must say that is not a
    // connection: an explicitly configured worker is required first, and
    // the production sign-in connection is the panel below.
    const codex = page.getByRole("article", { name: "Codex App Server" });
    await expect(codex.getByText("Available", { exact: true })).toBeVisible();
    await expect(
      codex.getByText(/does not mean Codex is connected/),
    ).toBeVisible();
    await expect(
      codex.getByText(/worker must be explicitly configured/),
    ).toBeVisible();
    await expect(codex.getByText(/isolated process home/)).toBeVisible();
    await expect(
      codex.getByText(
        /^Live chat providers are off\. Set FOUNDEROS_CHAT_LIVE_PROVIDERS=1 .* No setting or sign-in on this page turns it on\.$/,
      ),
    ).toBeVisible();
    await expect(
      codex.getByText(/own Sign in with ChatGPT connection below/),
    ).toBeVisible();
    await scan(page);
  });

  await test.step("Keep the browser session across a web restart and revoke it on sign-out", async () => {
    await slot.restartWeb();
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Providers" }),
    ).toBeVisible();
    await page.goto(slot.origin);
    await expect(dashboard).toBeVisible();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("link", { name: "Reopen onboarding" }).click();
    await expect(onboarding).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Finish setup" }),
    ).toHaveCount(0);
    await page.getByRole("link", { name: "Back to Settings" }).click();
    await clickUntilRequest(
      page.getByRole("button", { name: "Sign out" }),
      `${slot.origin}/api/auth/session`,
      "DELETE",
    );
    await expect(signIn).toBeVisible();
    await page.goto(slot.origin);
    await expect(signIn).toBeVisible();
    await expect(dashboard).toHaveCount(0);
  });
});
