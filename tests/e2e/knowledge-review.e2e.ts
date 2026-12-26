import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

/** One request as the page would send it; its JSON answer. */
async function send(page: Page, method: string, path: string, body?: unknown) {
  const { status, data } = await page.evaluate(
    async ([method, path, body]) => {
      const response = await fetch(path, {
        method,
        headers: {
          "X-FounderOS-Request": "1",
          ...(body && { "Content-Type": "application/json" }),
        },
        ...(body && { body }),
      });
      return {
        status: response.status,
        data: (await response.json()) as unknown,
      };
    },
    [method, path, body === undefined ? "" : JSON.stringify(body)] as const,
  );
  expect(status, `${method} ${path}`).toBeLessThan(300);
  return data as Record<string, unknown>;
}

/** Signs in and records one decision to propose from. */
async function setUp(
  page: Page,
  slot: { origin: string; issueOwnerCode: () => Promise<string> },
) {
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
  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(
    page.getByRole("heading", { name: "Founder dashboard" }),
  ).toBeVisible();

  const { projects } = await send(page, "GET", "/api/projects");
  const project = (projects as { id: string }[])[0]!.id;
  const second = crypto.randomUUID();
  await send(page, "POST", "/api/projects", { id: second, name: "Second" });
  const opportunity = crypto.randomUUID();
  const record = `/api/opportunities/${opportunity}`;
  await send(page, "POST", `/api/opportunities?project=${project}`, {
    id: opportunity,
    fields: { name: "Exports" },
  });
  await send(page, "POST", `${record}/actions?project=${project}`, {
    action: "decide",
    to: "screening",
    expectedDecision: 0,
    rationale: "Worth a look",
    alternatives: "",
  });

  const list = `${slot.origin}/memory?project=${project}`;
  const from = `${list}&record=decision&id=${opportunity}&seq=1`;
  const text = page.getByLabel("Exact text to write");
  const create = page.getByRole("button", { name: "Create proposal" });
  const item = (name: string) => page.getByRole("button", { name });
  async function fill(name: string) {
    await page.getByLabel("Path").fill(`knowledge/${name.toLowerCase()}.md`);
    await page.getByLabel("Title").fill(name);
  }

  /** Proposes the decision, without the page. */
  async function propose(name: string) {
    const at = `project=${project}`;
    const ref = { record: "decision", id: opportunity, seq: 1 };
    const { text, sha256 } = await send(
      page,
      "GET",
      `/api/knowledge/source?${at}&record=decision&id=${opportunity}&seq=1`,
    );
    await send(page, "POST", `/api/knowledge?${at}`, {
      id: crypto.randomUUID(),
      text,
      kind: "strategy",
      reason: "",
      target: {
        mode: "create",
        scope: "project",
        path: `knowledge/${name.toLowerCase()}.md`,
        title: name,
      },
      source: { ...ref, sha256 },
    });
  }
  return {
    project,
    second,
    record,
    list,
    from,
    text,
    create,
    item,
    fill,
    propose,
  };
}

test("a new proposal is stored once and then opened", async ({
  page,
  slot,
}) => {
  const { from, list, create, item, fill } = await setUp(page, slot);

  // A lost answer is sent again without a second proposal.
  await page.goto(from);
  await fill("First");
  let lost = false;
  await page.route("**/api/knowledge?*", async (route) => {
    if (lost || route.request().method() !== "POST") return route.fallback();
    lost = true;
    await route.fetch();
    return route.abort();
  });
  await create.click();
  await expect(page.getByText("The request failed.")).toBeVisible();
  await create.click();
  await expect(page.getByText("Proposal created.")).toBeVisible();
  await expect(item("First")).toHaveCount(1);
  await page.unroute("**/api/knowledge?*");
  await expect(
    page.getByRole("heading", { name: "Review: First" }),
  ).toBeFocused();

  // Reloading does not offer the same source again.
  await page.reload();
  await expect(item("First")).toBeVisible();
  await expect(page).toHaveURL(list);
  await expect(create).toHaveCount(0);

  // The keyboard opens a proposal and lands on it.
  await item("First").press("Enter");
  await expect(
    page.getByRole("heading", { name: "Review: First" }),
  ).toBeFocused();
});

test("typed text survives other decisions and a changed source", async ({
  page,
  slot,
}) => {
  const { from, project, record, text, create, item, fill, propose } =
    await setUp(page, slot);
  await propose("First");

  // Typed text survives a decision on another proposal.
  await page.goto(from);
  await text.fill("Typed by the owner.");
  await item("First").click();
  await page.getByRole("button", { name: "Reject" }).click();
  await expect(page.getByText("Rejected.", { exact: true })).toBeVisible();
  await expect(text).toHaveValue("Typed by the owner.");

  // It also survives a source that changed, and can then be sent.
  await send(page, "PUT", `${record}?project=${project}`, {
    expectedRevision: 1,
    fields: { name: "Exports renamed" },
  });
  await fill("Third");
  await create.click();
  await expect(
    page.getByText("The source has changed. Your text is kept"),
  ).toBeVisible();
  // The new source has been read; the review panel has similar words.
  await expect(
    page.getByRole("heading", { name: "The source as it is now" }),
  ).toBeVisible();
  await expect(page.getByText("Exports renamed").first()).toBeVisible();
  await expect(text).toHaveValue("Typed by the owner.");
  await create.click();
  await expect(page.getByText("Proposal created.")).toBeVisible();
});

test("typed text is not dropped without a question", async ({ page, slot }) => {
  const { list, from, second, text, item, propose } = await setUp(page, slot);
  await propose("First");
  await propose("Other");

  // Opening another proposal asks before an edit is dropped.
  await page.goto(list);
  await item("First").click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await text.fill("Edited, not saved.");
  page.once("dialog", (dialog) => void dialog.dismiss());
  await item("Other").click();
  await expect(text).toHaveValue("Edited, not saved.");

  // So does another project.
  const project = page.getByLabel("Project");
  const chosen = await project.inputValue();
  page.once("dialog", (dialog) => void dialog.dismiss());
  await project.selectOption(second);
  await expect(text).toHaveValue("Edited, not saved.");
  await expect(project).toHaveValue(chosen);
  page.once("dialog", (dialog) => void dialog.accept());
  await item("Other").click();
  await expect(text).toBeHidden();

  // And for a new proposal.
  await page.goto(from);
  await text.fill("Typed by the owner.");
  page.once("dialog", (dialog) => void dialog.dismiss());
  await project.selectOption(second);
  await expect(text).toHaveValue("Typed by the owner.");
});

test("the list is of the chosen project, or says it could not be read", async ({
  page,
  slot,
}) => {
  const { list, project, second, item, propose } = await setUp(page, slot);
  await propose("Third");
  await page.goto(list);
  await expect(item("Third")).toBeVisible();

  // A late answer about the project left behind is dropped.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let answered = () => {};
  const late = new Promise<void>((resolve) => (answered = resolve));
  await page.route("**/api/knowledge?*state=proposed*", async (route) => {
    if (!route.request().url().includes(project)) return route.fallback();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response }).catch(() => undefined);
    answered();
  });
  await page.getByLabel("State").selectOption("proposed");
  await page.getByLabel("Project").selectOption(second);
  await expect(page.getByText("No proposals match.")).toBeVisible();
  release();
  await late;
  await page.evaluate(() => new Promise((done) => setTimeout(done, 300)));
  await expect(page.getByText("No proposals match.")).toBeVisible();
  await expect(item("Third")).toHaveCount(0);

  // A failed read says so and can be tried again.
  await page.route("**/api/knowledge?*", (route) => route.abort());
  await page.goto(list);
  await expect(page.getByText("could not be loaded")).toBeVisible();
  await expect(page.getByText("Loading…")).toHaveCount(0);
  await page.unroute("**/api/knowledge?*");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(item("Third")).toBeVisible();

  await page.route("**/api/projects", (route) => route.abort());
  await page.goto(`${slot.origin}/memory`);
  await expect(page.getByText("projects could not be loaded")).toBeVisible();
  await page.unroute("**/api/projects");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(item("Third")).toBeVisible();
});

test("the form says when the documents could not be read", async ({
  page,
  slot,
}) => {
  const { list, item, propose } = await setUp(page, slot);
  await propose("First");
  await page.goto(list);
  await item("First").click();
  const documents = page.getByRole("combobox", { name: /^Document/ });

  await page.route("**/api/documents?*", (route) => route.abort());
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("combobox", { name: /^Change/ }).selectOption("append");
  await expect(
    page.getByText("The documents could not be loaded."),
  ).toBeVisible();
  await expect(documents).not.toContainText("No document");
  await page.unroute("**/api/documents?*");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(documents).toContainText("No document");
});

test("an edit survives a version saved meanwhile", async ({ page, slot }) => {
  const { list, project, text, item, propose } = await setUp(page, slot);
  await propose("First");
  await page.goto(list);
  await item("First").click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await text.fill("Typed by the owner.");

  // Another tab saves a version first.
  const { proposals } = await send(
    page,
    "GET",
    `/api/knowledge?project=${project}`,
  );
  const id = (proposals as { id: string }[])[0]!.id;
  await send(page, "POST", `/api/knowledge/${id}/versions?project=${project}`, {
    version: 1,
    text: "Saved in another tab.",
    kind: "strategy",
    reason: "",
    target: {
      mode: "create",
      scope: "project",
      path: "knowledge/first.md",
      title: "First",
    },
  });
  const save = page.getByRole("button", { name: "Save new version" });
  await save.click();
  await expect(page.getByText("A newer version was saved")).toBeVisible();
  await expect(page.getByText("Saved in another tab.")).toBeVisible();
  await expect(text).toHaveValue("Typed by the owner.");
  await save.click();
  await expect(page.getByText("New version saved.")).toBeVisible();
  await expect(page.getByLabel("Exact text", { exact: true })).toHaveText(
    "Typed by the owner.",
  );
});

for (const next of ["proposal", "project"] as const) {
  test(`a refused edit does not replace the ${next} opened since`, async ({
    page,
    slot,
  }) => {
    const { list, project, second, item, propose } = await setUp(page, slot);
    await propose("First");
    const { proposals } = await send(
      page,
      "GET",
      `/api/knowledge?project=${project}`,
    );
    const id = (proposals as { id: string }[])[0]!.id;
    await propose("Other");
    await page.goto(list);
    await item("First").click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await send(
      page,
      "POST",
      `/api/knowledge/${id}/versions?project=${project}`,
      {
        version: 1,
        text: "Saved in another tab.",
        kind: "strategy",
        reason: "",
        target: {
          mode: "create",
          scope: "project",
          path: "knowledge/first.md",
          title: "First",
        },
      },
    );
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(
      "**/versions?*",
      async (route) => {
        await held;
        await route.continue();
      },
      { times: 1 },
    );
    const refused = page.waitForResponse((r) => r.url().includes("/versions?"));
    await page.getByRole("button", { name: "Save new version" }).click();
    const opened =
      next === "proposal"
        ? page.getByRole("heading", { name: "Review: Other" })
        : page.getByText("No proposals yet.");
    if (next === "proposal") await item("Other").click();
    else await page.getByLabel("Project").selectOption(second);
    await expect(opened).toBeVisible();
    release();
    expect((await refused).status()).toBe(409);
    await page.evaluate(() => new Promise((done) => setTimeout(done, 500)));
    await expect(opened).toBeVisible();
    await expect(page.getByText("Saved in another tab.")).toHaveCount(0);
    await expect(page.getByText("Your text is kept")).toHaveCount(0);
  });
}

test("a new document says it is not marked; added text does not", async ({
  page,
  slot,
}) => {
  const { list, project, item, propose, record } = await setUp(page, slot);
  await propose("Fresh");
  await page.goto(list);
  await item("Fresh").click();
  await page.getByRole("button", { name: "Approve and apply" }).click();
  await expect(page.getByText("Approved and applied.")).toBeVisible();
  const note = page.getByText("The new document is not marked");
  await expect(note).toBeVisible();
  const mark = page.getByRole("link", { name: "Mark it in Documents" });
  await expect(mark).toHaveAttribute(
    "href",
    new RegExp(`^/documents\\?project=${project}&document=[0-9a-f-]+$`),
  );
  // The approval itself offers no marking. "Preference" is also a kind here.
  await expect(page.getByRole("option", { name: "Constraint" })).toHaveCount(0);

  // Text added to an existing document says nothing about marks.
  const { documents } = await send(
    page,
    "GET",
    `/api/documents?project=${project}`,
  );
  const fresh = (documents as { id: string; path: string }[]).find((d) =>
    d.path.endsWith("knowledge/fresh.md"),
  )!;
  const at = `project=${project}`;
  const opportunity = record.replace("/api/opportunities/", "");
  const { text, sha256 } = await send(
    page,
    "GET",
    `/api/knowledge/source?${at}&record=decision&id=${opportunity}&seq=1`,
  );
  await send(page, "POST", `/api/knowledge?${at}`, {
    id: crypto.randomUUID(),
    text,
    kind: "strategy",
    reason: "",
    target: { mode: "append", scope: "project", documentId: fresh.id },
    source: { record: "decision", id: opportunity, seq: 1, sha256 },
  });
  await page.goto(list);
  await page
    .getByRole("listitem")
    .filter({ hasText: "Proposed" })
    .getByRole("button", { name: "Fresh" })
    .click();
  await expect(note).toBeHidden();
  await page.getByRole("button", { name: "Approve and apply" }).click();
  await expect(page.getByText("Approved and applied.")).toBeVisible();
  await expect(note).toBeHidden();
});
