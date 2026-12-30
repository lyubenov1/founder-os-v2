import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { signIn, test, type Slot } from "./fixtures.js";

/*
 * The server sends a page before its script runs. What is typed, chosen or
 * clicked in between must take effect, so a control waits until it can.
 */

const second = randomUUID();

/** Signs in, adds a second project and returns the first one. */
async function start(page: Page, slot: Slot) {
  await signIn(page, slot);
  return page.evaluate(async (id) => {
    const created = await fetch("/api/projects", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-founderos-request": "1",
      },
      body: JSON.stringify({ id, name: "Second" }),
    });
    if (!created.ok) throw new Error(await created.text());
    const response = await fetch("/api/projects");
    const { projects } = (await response.json()) as {
      projects: { id: string; isInitial: boolean }[];
    };
    return projects.find(({ isInitial }) => isInitial)!.id;
  }, second);
}

/** Opens a page whose scripts arrive late. */
async function early(page: Page, address: string) {
  await page.unroute("**/_next/static/**");
  await page.route("**/_next/static/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    // The page may be gone by then.
    await route.continue().catch(() => {});
  });
  await page.goto(address, { waitUntil: "commit" });
}

/** The page script runs: it offers the commands only then. */
const running = (page: Page) =>
  expect(page.getByRole("button", { name: "Commands" })).toBeEnabled();

test("a chat message typed early stays", async ({ page, slot }) => {
  const project = await start(page, slot);
  await early(page, `${slot.origin}/chat?project=${project}`);
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("Typed early");
  await running(page);
  await expect(message).toHaveValue("Typed early");

  await early(page, page.url());
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(message).toBeFocused();
});

test("the choice of a project made early opens it", async ({ page, slot }) => {
  const project = await start(page, slot);
  for (const path of ["chat", "runs", "approvals", "opportunities"]) {
    await early(page, `${slot.origin}/${path}?project=${project}`);
    await page
      .getByRole("main")
      .or(page.getByRole("banner"))
      .getByRole("combobox", { name: "Project", exact: true })
      .selectOption(second);
    await expect(page).toHaveURL(new RegExp(`/${path}\\?project=${second}`));
  }
  await early(page, `${slot.origin}/chat?project=${project}`);
  await page.getByRole("button", { name: "New project" }).click();
  await expect(page.getByLabel("Project name")).toBeVisible();

  await early(page, slot.origin);
  await page.getByRole("main").getByLabel("Project").selectOption(second);
  await expect(page).toHaveURL(new RegExp(`/\\?project=${second}`));
});

test("an early click on Refresh status and Reindex is done", async ({
  page,
  slot,
}) => {
  const project = await start(page, slot);
  await early(page, slot.origin);
  const refreshed = page.waitForRequest(/[?&]_rsc=/, { timeout: 10_000 });
  await page.getByRole("button", { name: "Refresh status" }).click();
  await refreshed;

  await early(page, `${slot.origin}/documents?project=${project}`);
  await page.getByRole("button", { name: "Reindex" }).click();
  await expect(page.getByText("Reindexed.")).toBeVisible();
});

test("filters and a file name set early stay", async ({ page, slot }) => {
  const project = await start(page, slot);
  await early(page, `${slot.origin}/documents?project=${project}`);
  const file = page.getByLabel("New file");
  await file.fill("knowledge/early.md");
  await running(page);
  await expect(file).toHaveValue("knowledge/early.md");
  await early(page, `${slot.origin}/documents?project=${project}`);
  await file.fill("knowledge/early.md");
  await page.getByRole("button", { name: "Start" }).click();
  await expect(
    page.getByRole("heading", { name: "knowledge/early.md" }),
  ).toBeVisible();

  await early(page, `${slot.origin}/search?project=${project}`);
  const owner = page.getByLabel("Include owner profile");
  await owner.check();
  await running(page);
  await expect(page.getByLabel("Words")).toBeEnabled();
  await expect(owner).toBeChecked();

  await early(page, `${slot.origin}/memory?project=${project}`);
  const state = page.getByLabel("State");
  const kind = page.getByLabel("Kind");
  await state.selectOption("proposed");
  await kind.selectOption("fact");
  await running(page);
  await expect(state).toHaveValue("proposed");
  await expect(kind).toHaveValue("fact");

  await early(page, `${slot.origin}/opportunities?project=${project}`);
  const board = page.getByRole("button", { name: "Board" });
  await board.click();
  await running(page);
  await expect(board).toHaveAttribute("aria-pressed", "true");
  await early(page, `${slot.origin}/opportunities?project=${project}`);
  const stage = page.getByRole("combobox", { name: /^Stage/ });
  const words = page.getByRole("searchbox", { name: "Text" });
  const scored = page.getByRole("combobox", { name: /^Scored/ });
  await stage.selectOption("open");
  await words.fill("early");
  await scored.selectOption("yes");
  await running(page);
  await expect(stage).toHaveValue("open");
  await expect(words).toHaveValue("early");
  await expect(scored).toHaveValue("yes");
});

test("the theme and the side bar follow an early choice", async ({
  page,
  slot,
}) => {
  await start(page, slot);
  await early(page, `${slot.origin}/settings`);
  await page.getByLabel("Color theme").selectOption("light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await early(page, `${slot.origin}/settings`);
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(
    page.getByRole("button", { name: "Expand sidebar" }),
  ).toBeVisible();
});

test("a new search replaces one that still runs", async ({ page, slot }) => {
  const project = await start(page, slot);
  await page.evaluate(async (project) => {
    for (const name of ["Walrus", "Narwhal"]) {
      const response = await fetch(`/api/opportunities?project=${project}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-founderos-request": "1",
        },
        body: JSON.stringify({ id: crypto.randomUUID(), fields: { name } }),
      });
      if (!response.ok) throw new Error(await response.text());
    }
  }, project);
  // The search of the address is answered only after the next one.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/search\?.*q=walrus/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${slot.origin}/search?project=${project}&q=walrus`);
  const status = page.getByRole("main").getByRole("status").first();
  await expect(status).toHaveText("Searching…");
  const words = page.getByRole("searchbox", { name: "Words", exact: true });
  await words.fill("narwhal");
  await words.press("Enter");
  const records = page.getByRole("region", { name: "Records" });
  await expect(records.getByRole("link", { name: "Narwhal" })).toBeVisible();
  const late = page.waitForResponse(/\/api\/search\?.*q=walrus/);
  release();
  await (await late).finished();
  // Time in which a page that took the late answer would show it.
  await page.waitForTimeout(500);
  await expect(records.getByRole("link", { name: "Narwhal" })).toBeVisible();
  await expect(records.getByRole("link", { name: "Walrus" })).toHaveCount(0);
  await expect(page).toHaveURL(/[?&]q=narwhal(&|$)/);
});
