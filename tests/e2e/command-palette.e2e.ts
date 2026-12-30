import { randomUUID } from "node:crypto";
import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

async function enterCode(page: Page, origin: string, code: string) {
  await page.goto(`${origin}/onboarding`);
  const input = page.getByLabel("One-time code");
  const { tracing } = page.context();
  // Keep the one-time code out of the trace.
  await tracing.stopChunk();
  try {
    await input.fill(code);
  } finally {
    await tracing.startChunk();
  }
  await input.press("Enter");
}

const overflow = (page: Page) =>
  page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth - root.clientWidth;
  });

test("the command palette goes to pages, filters, searches and gives focus back", async ({
  page,
  slot,
}, info) => {
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const field = palette.getByRole("combobox");
  const options = palette.getByRole("option");
  const button = page.getByRole("button", { name: "Commands" });

  // Not offered before setup is done.
  await enterCode(page, slot.origin, await slot.issueOwnerCode());
  const skip = page.getByRole("button", { name: "Skip for now" });
  await expect(skip).toBeEnabled();
  await expect(button).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette).toHaveCount(0);
  await skip.click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();

  // Every entry of the side bar is there, and arrows wrap around.
  await button.click();
  await expect(field).toBeFocused();
  const labels = await page
    .getByRole("navigation", { name: "Workspace", includeHidden: true })
    .locator("a .side-label")
    .allTextContents();
  expect(await options.allTextContents()).toEqual([
    ...labels,
    "New chat",
    "Capture a signal",
  ]);
  await field.press("ArrowUp");
  await expect(
    palette.getByRole("option", { name: "Capture a signal", selected: true }),
  ).toBeInViewport();
  await field.press("ArrowDown");
  await expect(
    palette.getByRole("option", { name: "Overview", selected: true }),
  ).toBeVisible();
  await field.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(button).toBeFocused();

  // From a text field: the text, the selection and the focus stay.
  await page.goto(`${slot.origin}/chat`);
  const project = new URL(page.url()).searchParams.get("project")!;
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(button).toBeEnabled();
  await composer.fill("Half a thought");
  await composer.press("ArrowLeft");
  await composer.evaluate((node) =>
    node.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        code: "KeyK",
        metaKey: true,
        ctrlKey: false,
        isComposing: true,
        bubbles: true,
      }),
    ),
  );
  await expect(palette).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await expect(field).toBeFocused();
  // Pressed again it does not open a second one.
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette).toHaveCount(1);
  await field.press("Escape");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("Half a thought");
  expect(
    await composer.evaluate((node: HTMLTextAreaElement) => node.selectionStart),
  ).toBe("Half a thought".length - 1);

  // Both themes and the three widths.
  const { width, height } = page.viewportSize()!;
  for (const theme of ["light", "dark"]) {
    await page.getByLabel("Color theme").selectOption(theme);
    for (const size of info.project.name === "desktop"
      ? [width, 390]
      : [width]) {
      await page.setViewportSize({ width: size, height });
      expect(await overflow(page)).toBe(0);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({
        path: info.outputPath(`topbar-${theme}-${size}.png`),
      });
      await page.keyboard.press("ControlOrMeta+k");
      await field.fill("s");
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      await page.screenshot({
        path: info.outputPath(`palette-${theme}-${size}.png`),
      });
      await palette.getByRole("button", { name: "Close" }).click();
    }
  }

  // Enter opens the chosen page in the same project.
  await page.keyboard.press("ControlOrMeta+k");
  await field.fill("run");
  await expect(options).toHaveText([
    "Runs",
    "Local runtime",
    "Search for “run”",
  ]);
  await field.press("Enter");
  await expect(page).toHaveURL(`${slot.origin}/runs?project=${project}`);

  // The last entry searches for the typed words.
  await expect(button).toBeEnabled();
  await page.keyboard.press("ControlOrMeta+k");
  await field.fill("winter queues");
  await field.press("Enter");
  await expect(page).toHaveURL(
    `${slot.origin}/search?project=${project}&q=winter+queues`,
  );
  await expect(page.getByRole("searchbox", { name: "Words" })).toHaveValue(
    "winter queues",
  );

  // Not over another dialog.
  await page.goto(`${slot.origin}/opportunities?project=${project}`);
  await expect(button).toBeEnabled();
  await page.evaluate(() => {
    const dialog = document.createElement("dialog");
    dialog.textContent = "Another dialog";
    document.body.append(dialog);
    dialog.showModal();
  });
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByText("Another dialog")).toBeVisible();
  await expect(palette).toHaveCount(0);
});

test("a signal is captured from any page, once, and typed text is not lost", async ({
  page,
  slot,
}, info) => {
  await enterCode(page, slot.origin, await slot.issueOwnerCode());
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();
  // One answer to each dialog that asks before leaving: stay.
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });

  const button = page.getByRole("button", { name: /^Capture a signal/ });
  const dialog = page.getByRole("dialog", { name: "Capture a signal" });
  const text = dialog.getByRole("textbox", { name: "Text", exact: true });
  const save = dialog.getByRole("button", { name: "Capture", exact: true });
  const project = dialog.getByLabel("Goes to the project");
  const stored = () =>
    page.evaluate(async () => {
      const read = async (path: string) =>
        (await (await fetch(path)).json()) as Record<string, unknown[]>;
      const { projects } = await read("/api/projects");
      const query = `?project=${(projects![0] as { id: string }).id}`;
      return {
        signals: (await read(`/api/signals${query}`)).signals!.length,
        runs: (await read(`/api/history/runs${query}`)).runs!.length,
      };
    });

  // Escape keeps the text and says so, also on another page.
  await button.click();
  await expect(text).toBeFocused();
  await expect(project.locator("option:checked")).toHaveText("Default project");
  await text.fill("Fees rose again.");
  await text.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(button).toHaveText(/Unsaved/);
  await expect(button).toBeFocused();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(`${slot.origin}/settings`);
  await expect(button).toHaveText(/Unsaved/);

  // The session ends and a refresh shows the sign-in page: the text stays.
  await page.getByRole("link", { name: "Overview", exact: true }).click();
  await expect(button).toHaveText(/Unsaved/);
  await page.context().clearCookies();
  await page.getByRole("button", { name: "Refresh status" }).click();
  await expect(page.getByLabel("One-time code")).toBeVisible();
  await enterCode(page, slot.origin, await slot.issueOwnerCode());
  await expect(
    page.getByRole("heading", { name: "Set up your workspace" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Overview", exact: true }).click();
  await expect(button).toHaveText(/Unsaved/);

  // Kept text does not hold up the form of the Signals page.
  const projectId = await page.evaluate(async () => {
    const response = await fetch("/api/projects");
    return ((await response.json()) as { projects: { id: string }[] })
      .projects[0]!.id;
  });
  await page.goto(`${slot.origin}/signals?project=${projectId}`);
  const own = page.getByRole("main");
  await expect(
    own.getByRole("button", { name: "Capture", exact: true }),
  ).toBeEnabled();
  await own
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("From the page itself.");
  await own.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Untitled signal" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Overview", exact: true }).click();
  await expect(page).toHaveURL(`${slot.origin}/`);

  // Refused before it is saved: the text stays.
  await page.route(
    "**/api/signals?*",
    (route) =>
      route.fulfill({
        status: 401,
        json: { error: { code: "sign_in_required" } },
      }),
    { times: 1 },
  );
  await button.click();
  await expect(text).toHaveValue("Fees rose again.");
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("Your session ended.");
  await expect(text).toHaveValue("Fees rose again.");
  expect((await stored()).signals).toBe(1);

  // Saved, but the answer is lost: the repeat finds the first one.
  await page.route(
    "**/api/signals?*",
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("may be saved already");
  await expect(text).toHaveValue("Fees rose again.");
  const { width, height } = page.viewportSize()!;
  // A wide font, as some systems use by default: Verdana, or DejaVu Sans.
  await page.evaluate(() => {
    document.documentElement.style.fontFamily = 'Verdana, "DejaVu Sans"';
  });
  // The theme control is under the dialog, so the theme is set directly.
  const looks = async (name: string) => {
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      for (const size of info.project.name === "desktop"
        ? [width, 390]
        : [width]) {
        await page.setViewportSize({ width: size, height });
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual(
          [],
        );
        expect(await overflow(page)).toBe(0);
        await page.screenshot({
          path: info.outputPath(`${name}-${theme}-${size}.png`),
        });
      }
    }
  };
  await looks("capture");
  await save.click();
  const link = dialog.getByRole("link", { name: "Open the signal" });
  await expect(link).toBeVisible();
  await expect(dialog).toContainText("already captured in the project");
  await looks("captured");
  expect(await stored()).toEqual({ signals: 2, runs: 0 });
  // The owner is still where they were, and nothing is unsaved.
  await expect(page).toHaveURL(`${slot.origin}/`);
  await dialog.getByRole("button", { name: "Capture another" }).click();
  await expect(text).toBeFocused();
  await expect(text).toHaveValue("");

  // Closed while saving: the answer is not lost.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    "**/api/signals?*",
    async (route) => {
      await held;
      await route.continue();
    },
    { times: 1 },
  );
  await text.fill("Buyers want exports.");
  await save.click();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(button).toHaveText(/Saving…/);
  release();
  await expect(button).toHaveText(/Saved/);
  await button.click();
  await expect(dialog).toContainText("Captured in the project");
  await link.click();
  await expect(
    page.getByRole("heading", { name: "Untitled signal" }),
  ).toBeVisible();
  expect(asked).toEqual([]);

  // From the palette, over a text field that gets the focus back.
  await page.goto(`${slot.origin}/chat`);
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(button).toBeEnabled();
  await composer.fill("Half a thought");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: /^Go to a page/ }).fill("capture");
  await page.keyboard.press("Enter");
  await expect(text).toBeFocused();
  await text.fill("Never mind");
  await dialog.getByRole("button", { name: "Discard text" }).click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("Half a thought");
  await expect(button).not.toHaveText(/Unsaved/);

  // Kept text stays with the project it was typed for, also where the page
  // names none; without text the page's project counts.
  const second = randomUUID();
  await page.evaluate(async (id) => {
    await fetch("/api/projects", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-FounderOS-Request": "1",
      },
      body: JSON.stringify({ id, name: "Second" }),
    });
  }, second);
  await page.goto(`${slot.origin}/runs?project=${second}`);
  await button.click();
  await expect(project.locator("option:checked")).toHaveText("Second");
  await text.fill("For the second project");
  await text.press("Escape");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(`${slot.origin}/settings`);
  await button.click();
  await expect(text).toHaveValue("For the second project");
  await expect(project.locator("option:checked")).toHaveText("Second");
  await dialog.getByRole("button", { name: "Discard text" }).click();
  await button.click();
  await expect(project.locator("option:checked")).toHaveText("Default project");
  await text.press("Escape");

  // Where the browser cannot keep the text, leaving the page asks.
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error("Full");
    };
  });
  await button.click();
  await text.fill("Too much for the tab");
  await expect(dialog).toContainText("until you leave or reload the page");
  await text.press("Escape");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect.poll(() => asked).toEqual(["beforeunload"]);
  await expect(button).toHaveText(/Unsaved/);
});
