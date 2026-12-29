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
