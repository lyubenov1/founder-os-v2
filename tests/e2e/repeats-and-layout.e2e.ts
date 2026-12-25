import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.js";

type Slot = { origin: string; issueOwnerCode: () => Promise<string> };

async function signIn(page: Page, slot: Slot) {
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
}

/** Calls the API from the page, as the owner's browser would. */
async function api<T>(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const { status, text } = await page.evaluate(
    async ([m, p, b]) => {
      const response = await fetch(p, {
        method: m,
        headers: {
          "X-FounderOS-Request": "1",
          ...(b ? { "Content-Type": "application/json" } : {}),
        },
        ...(b ? { body: b } : {}),
      });
      return { status: response.status, text: await response.text() };
    },
    [method, path, body === undefined ? "" : JSON.stringify(body)] as const,
  );
  expect(status, `${method} ${path}: ${text}`).toBeLessThan(300);
  return JSON.parse(text) as T;
}

const projectOf = async (page: Page) =>
  (await api<{ projects: { id: string }[] }>(page, "GET", "/api/projects"))
    .projects[0]!.id;

/** The server saves the next matching POST, but its answer never arrives. */
async function loseAnswer(page: Page, url: string) {
  let lost = false;
  await page.route(url, async (route) => {
    if (lost || route.request().method() !== "POST") return route.fallback();
    lost = true;
    await route.fetch();
    await route.abort();
  });
}

const experimentFields = (hypothesisId: string) => ({
  hypothesisId,
  type: "interview",
  population: "",
  method: "",
  measure: "Yes answers",
  successThreshold: "3 of 5",
  plannedStart: null,
  plannedEnd: null,
  costCeilingMinor: null,
  currency: null,
});

test("a signal entry whose answer was lost is saved once and keeps typed text", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  const project = await projectOf(page);
  const { id } = await api<{ id: string }>(
    page,
    "POST",
    `/api/signals?project=${project}`,
    { content: "Buyers want exports.", title: "Exports" },
  );
  await page.goto(`${slot.origin}/signals/${id}?project=${project}`);
  const region = (name: string) => page.getByRole("region", { name });
  const failed = page.getByText("could not complete the request");

  // The same insight again is the one already saved.
  await loseAnswer(page, "**/insights?*");
  const insight = page.getByLabel("Insight", { exact: true });
  await insight.fill("Sent once");
  await page.getByLabel("What it implies").fill("Build it.");
  const saveInsight = page.getByRole("button", { name: "Save insight" });
  await saveInsight.click();
  await expect(failed).toBeVisible();
  await saveInsight.click();
  await expect(page.getByText("Insight saved.")).toBeVisible();
  await expect(region("Insights").getByText("Sent once")).toHaveCount(1);
  await expect(insight).toHaveValue("");

  // A changed claim is refused, the saved one is shown and the text stays.
  await loseAnswer(page, "**/claims?*");
  const claims = region("Claims");
  const statement = claims.getByLabel("Statement");
  await statement.fill("Exports sell");
  const addClaim = page.getByRole("button", { name: "Add claim" });
  await addClaim.click();
  await expect(failed).toBeVisible();
  await statement.fill("Exports might sell");
  await addClaim.click();
  await expect(claims.getByRole("alert")).toContainText(
    "Your changes were not saved",
  );
  await expect(claims.getByRole("listitem")).toHaveCount(1);
  await expect(claims.getByRole("listitem")).toContainText("Exports sell");
  await expect(statement).toHaveValue("Exports might sell");
  await claims
    .getByRole("button", { name: "Clear and start a new entry" })
    .click();
  await expect(statement).toHaveValue("");
  await statement.fill("Another claim");
  await addClaim.click();
  await expect(claims.getByRole("listitem")).toHaveCount(2);

  // An assessment made from an older version is refused and stays typed.
  const assessment = region("Assessment");
  await assessment.getByLabel("Verdict").selectOption("actionable");
  await assessment.getByLabel("Summary").fill("Mine");
  await api(page, "POST", `/api/signals/${id}/assessments?project=${project}`, {
    expectedVersion: 0,
    verdict: "promotional",
    summary: "From the other tab",
  });
  await page.getByRole("button", { name: "Save assessment" }).click();
  await expect(assessment.getByRole("alert")).toContainText(
    "A newer assessment was saved",
  );
  await expect(assessment.getByText("From the other tab")).toBeVisible();
  await expect(assessment.getByLabel("Summary")).toHaveValue("Mine");
  await page.getByRole("button", { name: "Save as a new version" }).click();
  await expect(assessment.getByText("Version 2: actionable")).toBeVisible();
  await expect(assessment.getByRole("alert")).toHaveCount(0);

  // The answer is lost and another entry refreshes the page. Sending the
  // assessment again is still the same request.
  await loseAnswer(page, "**/assessments?*");
  await assessment.getByLabel("Verdict").selectOption("already_known");
  await assessment.getByLabel("Summary").fill("Sent once");
  const saveAssessment = page.getByRole("button", { name: "Save assessment" });
  await saveAssessment.click();
  await expect(failed).toBeVisible();
  await statement.fill("A third claim");
  await addClaim.click();
  await expect(claims.getByRole("listitem")).toHaveCount(3);
  await expect(assessment.getByText("Version 3: already known")).toBeVisible();
  await expect(assessment.getByLabel("Summary")).toHaveValue("Sent once");
  await saveAssessment.click();
  await expect(page.getByText("Assessment saved.")).toBeVisible();
  await expect(assessment.getByLabel("Summary")).toHaveValue("");
  await expect(assessment.getByText(/^Version \d+:/)).toHaveCount(3);
});

test("experiment and score forms say what changed and keep typed text", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  const project = await projectOf(page);
  const id = crypto.randomUUID();
  const hypothesisId = crypto.randomUUID();
  const actions = `/api/opportunities/${id}/actions?project=${project}`;
  await api(page, "POST", `/api/opportunities?project=${project}`, {
    id,
    fields: { name: "Two tabs" },
  });
  for (const [hypothesis, statement] of [
    [hypothesisId, "They pay."],
    [crypto.randomUUID(), "They wait."],
  ]) {
    await api(page, "POST", actions, {
      action: "add_hypothesis",
      id: hypothesis,
      statement,
    });
  }
  await page.goto(`${slot.origin}/opportunities/${id}?project=${project}`);
  await page.getByRole("tab", { name: "Hypotheses and experiments" }).click();

  // The answer is lost, the draft is edited elsewhere, and the owner retries.
  await loseAnswer(page, "**/actions?*");
  await page.getByText("New experiment").click();
  await page.getByLabel("Measure").fill("Paid pilots");
  await page.getByLabel("Success threshold").fill("2 pilots");
  const add = page.getByRole("button", { name: "Add experiment" });
  await add.click();
  const card = page.getByRole("article");
  await expect(card).toHaveCount(1);
  const found = await api<{
    experiments: { id: string; revision: number }[];
  }>(page, "GET", `/api/opportunities/${id}?project=${project}`);
  const experimentId = found.experiments[0]!.id;
  await api(page, "POST", actions, {
    action: "edit_experiment",
    experimentId,
    expectedRevision: 1,
    fields: experimentFields(hypothesisId),
  });
  await add.click();
  await expect(page.getByRole("alert").filter({ hasText: /\w/ })).toContainText(
    "already added and may have been edited since",
  );
  await expect(card).toHaveCount(1);
  await expect(
    card.getByRole("definition").getByText("Yes answers"),
  ).toBeVisible();
  const form = page.locator("form").filter({ has: add });
  await expect(form.getByLabel("Measure")).toHaveValue("Paid pilots");
  await page
    .getByRole("button", { name: "Clear and start a new entry" })
    .click();
  await expect(form.getByLabel("Measure")).toHaveValue("");

  // Once planned, the hypothesis is fixed like the measure.
  await card.getByText("Edit experiment").click();
  const hypothesis = card.getByLabel("Hypothesis");
  await expect(hypothesis.locator("option")).toHaveCount(2);
  await card.getByRole("button", { name: "Mark planned" }).click();
  await expect(card.getByText("State: planned")).toBeVisible();
  await expect(hypothesis.locator("option")).toHaveCount(1);
  await expect(hypothesis).toHaveValue(hypothesisId);
  await card.getByLabel("Method").fill("Visit");
  await card.getByRole("button", { name: "Save experiment" }).click();
  await expect(card.getByRole("definition").getByText("Visit")).toBeVisible();

  // A score is not saved with weights the owner has not seen.
  await page.getByRole("tab", { name: "Score" }).click();
  const pain = page.getByRole("group", { name: /^Pain/ });
  await pain.getByLabel("Score").selectOption("8");
  await pain.getByLabel("Reason").fill("Often");
  await api(page, "PUT", `/api/opportunities/weights?project=${project}`, {
    expectedVersion: 1,
    weights: {
      pain: 5,
      willingness_to_pay: 20,
      reach: 35,
      feasibility: 15,
      structural_growth: 10,
      expansion: 10,
      bootstrappability: 5,
    },
  });
  await page.getByRole("button", { name: "Save score" }).click();
  await expect(page.getByText("The weights changed")).toBeVisible();
  await expect(page.getByText("Not scored.")).toBeVisible();
  await expect(pain.getByLabel("Reason")).toHaveValue("Often");
  await page.getByRole("button", { name: "Save with the new weights" }).click();
  await expect(page.getByText(/^Version 1,.*weights version 2$/)).toBeVisible();
});

test("failed reads on Signals and the Evidence tab can be retried", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  const project = await projectOf(page);
  const retry = page.getByRole("button", { name: "Retry" });
  const loading = page.getByText("Loading…");

  await page.route("**/api/projects", (route) => route.abort());
  await page.goto(`${slot.origin}/signals`);
  await expect(
    page.getByText("The projects could not be loaded"),
  ).toBeVisible();
  await expect(loading).toHaveCount(0);
  await page.unroute("**/api/projects");
  await retry.click();
  await expect(
    page.getByRole("button", { name: "Capture", exact: true }),
  ).toBeEnabled();
  await expect(page.getByText("No signals captured")).toBeVisible();

  await page.route("**/api/signals?*", (route) => route.abort());
  await page.goto(`${slot.origin}/signals?project=${project}`);
  await expect(page.getByText("The list could not be loaded")).toBeVisible();
  await expect(loading).toHaveCount(0);
  await page.unroute("**/api/signals?*");
  await retry.click();
  await expect(page.getByText("No signals captured")).toBeVisible();
  await expect(retry).toHaveCount(0);

  const signal = await api<{ id: string }>(
    page,
    "POST",
    `/api/signals?project=${project}`,
    { content: "A text.", title: "A post" },
  );
  await page.route(`**/api/signals/${signal.id}?*`, (route) => route.abort());
  await page.goto(`${slot.origin}/signals/${signal.id}?project=${project}`);
  await expect(retry).toBeVisible();
  await page.unroute(`**/api/signals/${signal.id}?*`);
  await retry.click();
  await expect(page.getByRole("heading", { name: "A post" })).toBeVisible();

  const id = crypto.randomUUID();
  await api(page, "POST", `/api/opportunities?project=${project}`, {
    id,
    fields: { name: "Evidence" },
  });
  await page.route("**/api/opportunities/links?*", (route) => route.abort());
  await page.goto(`${slot.origin}/opportunities/${id}?project=${project}`);
  await page.getByRole("tab", { name: "Evidence" }).click();
  await expect(
    page.getByText("Signals and insights could not be loaded"),
  ).toBeVisible();
  await page.unroute("**/api/opportunities/links?*");
  await retry.click();
  await expect(page.getByLabel("Signal or insight")).toBeVisible();
});

test.describe("local day", () => {
  test.use({ timezoneId: "Pacific/Kiritimati", locale: "en-CA" });

  test("a signal shows the owner's day of capture", async ({ page, slot }) => {
    await signIn(page, slot);
    const project = await projectOf(page);
    const { id } = await api<{ id: string }>(
      page,
      "POST",
      `/api/signals?project=${project}`,
      { content: "Captured late." },
    );
    // Noon UTC is already the next day fourteen hours ahead.
    await page.route(`**/api/signals/${id}?*`, async (route) => {
      const response = await route.fetch();
      const detail = (await response.json()) as {
        signal: { createdAt: string };
      };
      detail.signal.createdAt = "2026-03-04T12:00:00.000Z";
      await route.fulfill({ response, json: detail });
    });
    await page.goto(`${slot.origin}/signals/${id}?project=${project}`);
    await expect(page.locator("time").first()).toHaveText("2026-03-05");
  });
});

const LONG_TEXTS = {
  "a long sentence":
    "Freelancers who send invoices late spend about four hours every week on reminders and would pay for a tool that sends them automatically without sounding rude to a good customer",
  "a web address":
    "See https://forum.example.com/t/freelancers-lose-hours-every-week-chasing-late-invoices-and-would-pay-for-help/184467",
  "one unbroken word": "invoice".repeat(26).slice(0, 181),
};

for (const [kind, long] of Object.entries(LONG_TEXTS)) {
  test(`pages fit the window with ${kind}`, async ({ page, slot }) => {
    await signIn(page, slot);
    const project = await projectOf(page);
    const query = `?project=${project}`;
    const signal = await api<{ id: string }>(
      page,
      "POST",
      `/api/signals${query}`,
      { content: `${long} text`, title: long, question: long },
    );
    const claimId = crypto.randomUUID();
    const insightId = crypto.randomUUID();
    const base = `/api/signals/${signal.id}`;
    await api(page, "POST", `${base}/claims${query}`, {
      id: claimId,
      statement: long,
      kind: "fact",
    });
    await api(page, "POST", `${base}/insights${query}`, {
      id: insightId,
      statement: long,
      implications: long,
      tags: ["t".repeat(40), "u".repeat(40)],
      claimIds: [claimId],
    });
    await api(page, "POST", `${base}/assessments${query}`, {
      expectedVersion: 0,
      verdict: "actionable",
      summary: long,
      scores: { novelty: { score: 4, reason: long } },
    });
    const id = crypto.randomUUID();
    await api(page, "POST", `/api/opportunities/links${query}`, {
      id,
      fields: { name: long, problem: long, nextAction: long },
      link: { signalId: signal.id, insightId, role: "supports", note: long },
    });
    const act = (body: object) =>
      api(page, "POST", `/api/opportunities/${id}/actions${query}`, body);
    await act({
      action: "decide",
      to: "screening",
      expectedDecision: 0,
      rationale: `First line\nSecond line ${long}`,
      alternatives: long,
    });
    const hypothesisId = crypto.randomUUID();
    const experimentId = crypto.randomUUID();
    await act({ action: "add_hypothesis", id: hypothesisId, statement: long });
    await act({
      action: "add_experiment",
      id: experimentId,
      fields: { ...experimentFields(hypothesisId), population: long },
    });
    for (const [index, to] of ["planned", "running"].entries()) {
      await act({
        action: "move_experiment",
        experimentId,
        expectedRevision: index + 1,
        to,
      });
    }
    await act({
      action: "observe",
      id: crypto.randomUUID(),
      experimentId,
      observedOn: "2026-01-02",
      what: "Seen first\nSeen second",
      source: long,
      quantity: null,
      kind: "did",
    });
    const source = await api<{ text: string; sha256: string }>(
      page,
      "GET",
      `/api/knowledge/source${query}&record=insight&id=${insightId}`,
    );
    await api(page, "POST", `/api/knowledge${query}`, {
      id: crypto.randomUUID(),
      text: source.text,
      kind: "fact",
      reason: long,
      target: {
        mode: "create",
        scope: "project",
        path: "knowledge/x.md",
        title: long,
      },
      source: { record: "insight", id: insightId, sha256: source.sha256 },
    });

    const fits = async (name: string) => {
      const widths = await page.evaluate(() => {
        const main = document.querySelector("main")!;
        const root = document.documentElement;
        return {
          page: root.scrollWidth - root.clientWidth,
          main: main.scrollWidth - main.clientWidth,
        };
      });
      expect.soft(widths, name).toEqual({ page: 0, main: 0 });
    };
    const listed = page.locator(".document-list > li").first();
    await page.goto(`${slot.origin}/signals${query}`);
    await expect(listed).toBeVisible();
    await fits("signals");
    await page.getByRole("button", { name: "Insights" }).click();
    await expect(listed).toBeVisible();
    await fits("insights");
    await page.goto(`${slot.origin}/signals/${signal.id}${query}`);
    await expect(
      page.getByRole("heading", { name: "Claims", exact: true }),
    ).toBeVisible();
    await fits("signal");
    await page.goto(`${slot.origin}/opportunities${query}`);
    await expect(page.getByRole("table")).toBeVisible();
    await fits("opportunities table");
    // Short words are not broken to make room for the long ones.
    const stage = page.getByRole("cell", { name: "Screening", exact: true });
    expect
      .soft(
        await stage.evaluate((cell) => cell.scrollWidth <= cell.clientWidth),
      )
      .toBe(true);
    await page.getByRole("button", { name: "Board" }).click();
    await fits("opportunities board");
    await page.goto(`${slot.origin}/opportunities/${id}${query}`);
    for (const tab of [
      "Record",
      "Score",
      "Hypotheses and experiments",
      "Evidence",
      "History",
    ]) {
      await page.getByRole("tab", { name: tab }).click();
      if (tab === "Evidence") {
        await expect(page.getByLabel("Signal or insight")).toBeVisible();
      }
      for (const summary of await page
        .getByRole("tabpanel", { name: tab })
        .locator("summary")
        .all()) {
        await summary.click();
      }
      await fits(tab);
    }
    const breaks = (text: string) =>
      page
        .getByText(text)
        .last()
        .evaluate((node) => getComputedStyle(node).whiteSpace);
    expect.soft(await breaks("Rationale: First line")).toBe("pre-wrap");
    expect.soft(await breaks("Seen first")).toBe("pre-wrap");
    await page.goto(`${slot.origin}/memory${query}`);
    await listed.getByRole("button").click();
    await expect(page.getByRole("heading", { name: /^Review:/ })).toBeVisible();
    await fits("knowledge review");
  });
}
