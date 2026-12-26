import { link, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";
import { test } from "./fixtures.js";

test("owner adds preferences, edits the profile and resolves a conflict", async ({
  page,
  slot,
}) => {
  const workspace = await slot.workspaceLocation();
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
  const strategy = page.getByRole("textbox", { name: "brain/strategy.md" });
  const configuration = page.getByRole("textbox", {
    name: "brain/configuration.md",
  });
  // Cleared texts create nothing, and the texts stay offered.
  await strategy.fill("");
  await configuration.fill("");
  await page.getByRole("button", { name: "Add preferences" }).click();
  await expect(
    page.getByText(
      "Nothing new was created. Documents shows which files exist and whether they go with chat turns.",
    ),
  ).toBeVisible();
  await expect(page.getByText("Saved your preferences.")).toBeHidden();
  await expect(configuration).toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await page.reload();
  await strategy.fill("# Strategy\n\nStay small.\n");
  await page.getByRole("button", { name: "Add preferences" }).click();
  await expect(page.getByText("Saved your preferences.")).toBeVisible();
  await page.reload();
  await expect(page.getByText("are not offered again")).toBeVisible();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();

  // Nothing can be started before the page knows its project.
  let answer!: () => void;
  const asked = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/projects", async (route) => {
    await asked;
    await route.continue();
  });
  await page.goto(`${slot.origin}/documents`);
  const start = page.getByRole("button", { name: "Start", exact: true });
  await expect(start).toBeDisabled();
  answer();
  await expect(start).toBeEnabled();
  await page.unroute("**/api/projects");
  const editor = page.getByRole("textbox", { name: "Markdown text" });
  const status = page.getByRole("main").getByRole("status").first();
  await page.getByRole("button", { name: "Owner profile" }).click();
  await editor.fill("First version");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(status).toHaveText("Saved.");

  const profile = join(workspace, "brain/founder.md");
  await writeFile(profile, "Changed outside");
  await editor.fill("My version");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Current text of the file" }),
  ).toHaveText("Changed outside");
  await expect(editor).toHaveValue("My version");
  expect(await readFile(profile, "utf8")).toBe("Changed outside");

  await page
    .getByRole("button", { name: "Replace the current text with mine" })
    .click();
  await expect(status).toHaveText("Saved.");
  expect(await readFile(profile, "utf8")).toBe("My version");

  await page.getByRole("button", { name: "Revision 1" }).click();
  await expect(page.getByRole("region", { name: "Revision 1" })).toHaveText(
    "First version",
  );

  // Renaming keeps text that is not saved yet.
  const [project] = await readdir(join(workspace, "projects"));
  const knowledge = join(workspace, "projects", project!, "knowledge");
  await page.getByLabel("New file").fill("knowledge/notes.md");
  await page.getByRole("button", { name: "Start" }).click();
  await editor.fill("---\nid: notes\n---\nsaved text");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(status).toHaveText("Saved.");
  await editor.fill("unsaved text");
  await page.getByLabel("Path").fill("knowledge/renamed.md");
  await page.getByRole("button", { name: "Rename" }).click();
  await expect(status).toHaveText("Renamed.");
  await expect(editor).toHaveValue("unsaved text");
  expect(await readFile(join(knowledge, "renamed.md"), "utf8")).toContain(
    "saved text",
  );

  // The preview renders Markdown and keeps raw HTML as text.
  await editor.fill(
    "---\nid: notes\n---\n# Heading\n\n<img src=x onerror=alert(1)>",
  );
  const preview = page.getByRole("region", { name: "Preview" });
  await expect(preview.getByRole("heading", { name: "Heading" })).toBeVisible();
  await expect(preview).toContainText("<img src=x onerror=alert(1)>");
  await expect(preview.locator("img")).toHaveCount(0);
  await editor.fill("unsaved text");

  // A duplicate ID is a conflict until the owner resolves it.
  const twin = join(knowledge, "twin.md");
  await writeFile(twin, "---\nid: notes\n---\nanother");
  await page.getByRole("button", { name: "Reindex" }).click();
  const resolve = page.getByRole("button", { name: /^Resolve / });
  await expect(resolve).toBeVisible();
  await unlink(twin);
  await resolve.click();
  await expect(status).toHaveText("Resolved.");
  await expect(resolve).toBeHidden();

  // An interrupted move left one file under two names; the owner keeps one.
  await link(join(knowledge, "renamed.md"), join(knowledge, "second.md"));
  await page.getByRole("button", { name: "Reindex" }).click();
  await page.getByRole("button", { name: /^Keep only .*second\.md$/ }).click();
  await expect(status).toHaveText("Completed the move.");
  expect(await readdir(knowledge)).toEqual(["second.md"]);

  // Unsaved text is not dropped by opening without asking.
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Owner profile" }).click();
  await expect(editor).toHaveValue("My version");
  await editor.fill("Not saved yet");
  page.once("dialog", (dialog) => void dialog.dismiss());
  await page.getByRole("button", { name: "Strategy" }).click();
  await expect(editor).toHaveValue("Not saved yet");

  // Excluding asks about unsaved text, and closes the editor only once done.
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "second", exact: true }).click();
  await expect(editor).toHaveValue(/saved text$/);
  await editor.fill("typed, not saved");
  const exclude = page.getByRole("button", { name: "Exclude from search" });
  const included = page.getByRole("button", { name: "Include second again" });
  page.once("dialog", (dialog) => void dialog.dismiss());
  await exclude.click();
  await expect(editor).toHaveValue("typed, not saved");
  await expect(included).toBeHidden();
  const excluding = "**/api/documents/*/exclude*";
  await page.route(excluding, (route) => route.abort());
  page.once("dialog", (dialog) => void dialog.accept());
  await exclude.click();
  await expect(status).toHaveText(
    "FounderOS could not complete the request. Try again.",
  );
  await expect(editor).toHaveValue("typed, not saved");
  await page.unroute(excluding);
  page.once("dialog", (dialog) => void dialog.accept());
  await exclude.click();
  await expect(status).toHaveText("Excluded. The file is kept.");
  await expect(editor).toBeHidden();
  await expect(included).toBeVisible();

  // While a save runs no other file opens, so "Saved." is the saved file's.
  await page.getByRole("button", { name: "Owner profile" }).click();
  await expect(editor).toHaveValue("My version");
  await editor.fill("Saved while held");
  let releaseSave = () => {};
  const saveHeld = new Promise<void>((resolve) => (releaseSave = resolve));
  const saving = "**/api/documents/*?project=*";
  await page.route(saving, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    await saveHeld;
    await route.fallback();
  });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Strategy" })).toBeDisabled();
  releaseSave();
  await expect(status).toHaveText("Saved.");
  await expect(
    page.getByRole("heading", { name: "Owner profile", level: 2 }),
  ).toBeVisible();
  await expect(editor).toHaveValue("Saved while held");
  await page.unroute(saving);

  // A list that cannot be loaded is not shown as files to create.
  const strategyFile = page.getByRole("button", { name: "Strategy" });
  const files = page.getByRole("region", { name: "Files" });
  const documentList = (url: URL) => url.pathname === "/api/documents";
  await page.route(documentList, (route) => route.abort());
  await page.goto(`${slot.origin}/documents`);
  await expect(files.getByRole("alert")).toContainText(
    "could not complete the request",
  );
  await expect(strategyFile).toBeHidden();
  await expect(page.getByText("not created")).toHaveCount(0);
  await page.unroute(documentList);
  await files.getByRole("button", { name: "Retry" }).click();
  await expect(strategyFile).toBeVisible();

  // So is a project list that cannot be loaded.
  await page.route("**/api/projects", (route) => route.abort());
  await page.goto(`${slot.origin}/documents`);
  await expect(
    page.getByText("The projects could not be loaded"),
  ).toBeVisible();
  await page.unroute("**/api/projects");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(strategyFile).toBeVisible();

  // A late list of the project left before shows neither its files nor
  // takes the place of the chosen one.
  const other = crypto.randomUUID();
  await page.evaluate(async (id) => {
    await fetch("/api/projects", {
      method: "POST",
      headers: {
        "X-FounderOS-Request": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id, name: "Other" }),
    });
  }, other);
  const firstList = (url: URL) =>
    url.pathname === "/api/documents" &&
    url.searchParams.get("project") === project;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(firstList, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${slot.origin}/documents?project=${project}`);
  const chosen = page.getByRole("combobox", { name: /^Project/ });
  await expect(chosen.getByRole("option", { name: "Other" })).toBeAttached();
  await chosen.selectOption(other);
  await expect(strategyFile).toBeVisible();
  const late = page.waitForResponse((response) =>
    firstList(new URL(response.url())),
  );
  release();
  await late;
  await page.unroute(firstList);
  // A later answer: by then the late list has been handled.
  await page.getByRole("button", { name: "Reindex" }).click();
  await expect(status).toHaveText("Reindexed.");
  await expect(chosen).toHaveValue(other);
  await expect(included).toBeHidden();

  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
});
