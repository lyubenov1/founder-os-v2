import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { signIn, test } from "./fixtures.js";

/* All companies, people and addresses here are synthetic. */

async function accessible(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
}

/** Whether the page can be scrolled sideways. */
const overflow = (page: Page) =>
  page.evaluate(() => {
    const root = document.documentElement;
    return root.scrollWidth - root.clientWidth;
  });

/** Both themes, and the narrow and wide layouts. */
async function presentable(page: Page) {
  const before = page.viewportSize()!;
  for (const theme of ["light", "dark"]) {
    await page.getByLabel("Color theme").selectOption(theme);
    await accessible(page);
  }
  // Also with a wide font, as some systems use by default.
  for (const font of ["", 'Verdana, "DejaVu Sans"']) {
    await page.evaluate((font) => {
      document.documentElement.style.fontFamily = font;
    }, font);
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await overflow(page), `${width} ${font}`).toBe(0);
    }
  }
  await page.evaluate(() => {
    document.documentElement.style.fontFamily = "";
  });
  await page.setViewportSize(before);
}

/** Sends a change to the API as the signed-in page does. */
const send = (page: Page, path: string, body: object) =>
  page.evaluate(
    async ([path, body]) => {
      const response = await fetch(path!, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-founderos-request": "1",
        },
        body: body!,
      });
      if (!response.ok) throw new Error(await response.text());
      return response.json() as Promise<unknown>;
    },
    [path, JSON.stringify(body)],
  );

/** A synthetic opportunity, taken to validated through the API. */
async function validated(page: Page, name: string, query = "") {
  const [id, hypothesisId, experimentId] = [1, 2, 3].map(() =>
    crypto.randomUUID(),
  );
  await send(page, `/api/opportunities${query}`, { id, fields: { name } });
  const act = (action: string, body: object) =>
    send(page, `/api/opportunities/${id}/actions${query}`, {
      action,
      ...body,
    });
  const decide = (to: string, expectedDecision: number, extra = {}) =>
    act("decide", { to, expectedDecision, rationale: "x", ...extra });
  const move = (to: string, expectedRevision: number, extra = {}) =>
    act("move_experiment", { experimentId, expectedRevision, to, ...extra });
  await decide("screening", 0);
  await decide("researching", 1);
  await decide("validating", 2);
  await act("add_hypothesis", { id: hypothesisId, statement: "They pay." });
  await act("add_experiment", {
    id: experimentId,
    fields: {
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
    },
  });
  await move("planned", 1);
  await move("running", 2);
  await act("observe", {
    id: crypto.randomUUID(),
    experimentId,
    observedOn: "2026-01-02",
    what: "Four said yes.",
    source: "Call notes",
    quantity: 4,
    kind: "said",
  });
  await move("completed", 3, { outcome: "met" });
  await decide("validated", 3, { confirmedEvidence: [experimentId] });
  return { id: id!, reopen: () => decide("validating", 4) };
}

const COMPANY = {
  name: "Example Ltd",
  domain: "example.com",
  profile: "",
  source: "Its website",
};
const PERSON = {
  name: "Ada Example",
  role: "",
  email: "ada@example.com",
  profile: "",
  source: "Its team page",
};

/** A synthetic lead without a contact, entered through the API. */
async function entered(page: Page, query = "", people: object[] = [PERSON]) {
  const { id: opportunityId } = await validated(page, "Invoice chasing", query);
  const [companyId, leadId] = [crypto.randomUUID(), crypto.randomUUID()];
  const act = (action: string, body: object) =>
    send(page, `/api/growth/actions${query}`, { action, ...body });
  await act("add_company", { id: companyId, fields: COMPANY });
  const contacts: string[] = [];
  for (const fields of people) {
    const id = crypto.randomUUID();
    await act("add_contact", {
      id,
      companyId,
      otherThan: contacts,
      fields: { ...PERSON, ...fields },
    });
    contacts.push(id);
  }
  await act("add_lead", {
    id: leadId,
    companyId,
    contactId: null,
    opportunityId,
    fields: {
      buyingSignal: "They hire.",
      signalSource: "",
      observedOn: null,
      criteria: "",
      confidence: null,
      fit: "",
    },
  });
  return { leadId, contacts, act };
}

test("owner records a lead, approves a draft and is stopped by do-not-contact", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  await page.getByRole("link", { name: "Leads and outreach" }).click();
  await expect(page.getByText("No leads yet.")).toBeVisible();
  await expect(page.getByText("this project has none now")).toBeVisible();
  await accessible(page);

  await validated(page, "Invoice chasing");
  await page.reload();
  await page.getByRole("button", { name: "Add a company first" }).click();
  const companies = page.getByRole("tabpanel", {
    name: "Companies and contacts",
  });
  await expect(companies.getByText("No companies yet.")).toBeVisible();
  await expect(
    companies.getByText("Only professional details that are publicly"),
  ).toBeVisible();
  await companies.getByText("New company", { exact: true }).click();
  const newCompany = companies.getByRole("form", { name: "New company" });
  const addCompany = async (name: string, domain: string) => {
    await newCompany.getByLabel("Company name").fill(name);
    await newCompany.getByLabel("Web domain").fill(domain);
    await newCompany.getByLabel("Source").fill("Its website");
    await newCompany.getByRole("button", { name: "Add company" }).click();
  };
  await addCompany("Example Ltd", "https://www.Example.com/about");
  const company = companies.getByRole("article", { name: "Example Ltd" });
  await expect(company).toContainText("Web domain: example.com");

  // The same company again is refused, with a link to the one on record.
  await addCompany("Example again", "example.com");
  await expect(newCompany.getByRole("alert")).toContainText(
    "Another record has this web address",
  );
  await newCompany.getByRole("link", { name: "Go to the existing" }).click();
  await expect(company).toBeFocused();
  await newCompany.getByLabel("Company name").fill("Other Ltd");
  await newCompany.getByLabel("Web domain").fill("example.org");
  await newCompany.getByRole("button", { name: "Add company" }).click();
  await expect(
    companies.getByRole("article", { name: "Other Ltd" }),
  ).toBeVisible();

  await company.getByText("New contact", { exact: true }).click();
  await company.getByLabel("Contact name").fill("Ada Example");
  await company.getByLabel("Professional email").fill("Ada@example.com");
  await company.getByLabel("Source").last().fill("Its team page");
  await company.getByRole("button", { name: "Add contact" }).click();
  const contact = companies.getByRole("article", { name: "Ada Example" });
  await expect(contact).toContainText("Role: Unknown");
  await presentable(page);

  // The tabs work with the keyboard.
  await page.getByRole("tab", { name: "Companies and contacts" }).focus();
  await page.keyboard.press("ArrowLeft");
  const leads = page.getByRole("tabpanel", { name: "Leads" });
  await leads.getByText("New lead", { exact: true }).click();
  await leads
    .getByLabel("For the opportunity or venture")
    .selectOption({ label: "Invoice chasing (opportunity)" });
  await leads
    .getByRole("combobox", { name: /^Company/ })
    .selectOption({ label: "Example Ltd (example.com)" });
  await leads
    .getByLabel("Contact (optional")
    .selectOption({ label: "Ada Example (ada@example.com)" });
  await leads
    .getByRole("textbox", { name: "Buying signal" })
    .fill("They hire.");
  await leads.getByRole("button", { name: "Add lead" }).click();
  await leads.getByRole("link", { name: "Ada Example, Example Ltd" }).click();

  await expect(
    page.getByRole("heading", { name: "Ada Example, Example Ltd" }),
  ).toBeVisible();
  const lead = page.getByRole("tabpanel", { name: "Lead" });
  await expect(
    lead.getByRole("definition").filter({ hasText: "Unknown" }),
  ).toHaveCount(5);
  await lead.getByLabel("New stage").selectOption("qualified");
  await lead.getByRole("button", { name: "Change stage" }).click();
  await expect(
    lead.getByRole("heading", { name: "Stage: Qualified" }),
  ).toBeVisible();
  await lead.getByLabel("New stage").selectOption("draft_ready");
  await lead.getByRole("button", { name: "Change stage" }).click();
  await expect(lead.getByText("needs an approved draft first")).toBeVisible();
  await presentable(page);

  await page.getByRole("tab", { name: "Drafts" }).click();
  const drafts = page.getByRole("tabpanel", { name: "Drafts" });
  await expect(
    drafts.getByText("FounderOS never sends a message."),
  ).toBeVisible();
  const newDraft = drafts.getByRole("form", { name: "New draft" });
  await newDraft.getByRole("textbox", { name: "Message" }).fill("Hello Ada");
  await newDraft.getByRole("button", { name: "Add draft" }).click();
  const draft = drafts.getByRole("article", { name: "Draft 1" });
  await expect(draft).toContainText("Recipient: ada@example.com");
  await draft.getByRole("button", { name: "Approve this version" }).click();
  await expect(draft).toContainText("Approved: this version");

  // An edit makes a version without approval.
  await draft.getByText("Edit", { exact: true }).click();
  await draft
    .getByRole("textbox", { name: "Message" })
    .fill("Hello Ada, a question");
  await draft.getByRole("button", { name: "Save", exact: true }).click();
  await expect(draft).toContainText("Not approved.");
  await expect(draft.getByRole("button", { name: "Copy text" })).toHaveCount(0);
  await draft.getByRole("button", { name: "Approve this version" }).click();
  await expect(draft.getByRole("button", { name: "Copy text" })).toBeEnabled();
  await page.context().grantPermissions(["clipboard-write"]);
  await draft.getByRole("button", { name: "Copy text" }).click();
  await expect(draft.getByText("Copied.")).toBeVisible();
  // Another version is not the one that was copied, nor the one sent.
  await draft.getByLabel("Sent on").fill("2026-01-04");
  await draft
    .getByRole("textbox", { name: "Message" })
    .fill("Hello Ada, two questions");
  await draft.getByRole("button", { name: "Save", exact: true }).click();
  await draft.getByRole("button", { name: "Approve this version" }).click();
  await expect(draft.getByRole("button", { name: "Copy text" })).toBeEnabled();
  await expect(draft.getByText("Copied.")).toHaveCount(0);
  await expect(
    draft.getByRole("button", { name: "Record as sent" }),
  ).toHaveCount(0);
  await expect(draft.getByLabel("Sent on")).toHaveValue("2026-01-04");
  await draft.getByRole("button", { name: "Discard my text" }).click();
  // Recorded in another tab first: what is typed here stays until discarded.
  await draft.getByLabel("Sent on").fill("2026-01-07");
  const elsewhere = await page.context().newPage();
  await elsewhere.goto(page.url());
  await elsewhere.getByRole("tab", { name: "Drafts" }).click();
  const same = elsewhere.getByRole("article", { name: "Draft 1" });
  await same.getByLabel("Sent on").fill("2026-01-05");
  await same.getByRole("button", { name: "Record as sent" }).click();
  await expect(same).toContainText("Recorded as sent on 2026-01-05.");
  await elsewhere.close();
  await draft.getByRole("button", { name: "Record as sent" }).click();
  await expect(draft).toContainText("This changed since you started");
  await expect(draft.getByLabel("Sent on")).toHaveValue("2026-01-07");
  await draft.getByRole("button", { name: "Discard my text" }).click();
  await expect(draft.getByLabel("Sent on")).toHaveCount(0);
  await expect(draft).toContainText("Recorded as sent on 2026-01-05.");
  await presentable(page);

  // Without a signal no draft is added, but typed text stays.
  await newDraft.getByRole("textbox", { name: "Message" }).fill("Hello again");
  const signal = async (value: string) => {
    await page.getByRole("tab", { name: "Lead" }).click();
    const box = lead.getByRole("textbox", { name: "Buying signal" });
    if (!(await box.isVisible()))
      await lead.getByText("Edit", { exact: true }).click();
    await box.fill(value);
    await lead.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Drafts" }).click();
  };
  await signal("");
  await expect(
    newDraft.getByRole("button", { name: "Add draft" }),
  ).toBeDisabled();
  await signal("They hire.");
  await expect(newDraft.getByRole("textbox", { name: "Message" })).toHaveValue(
    "Hello again",
  );

  // A second draft waits for approval when the contact opts out.
  await newDraft.getByRole("button", { name: "Add draft" }).click();
  const second = drafts.getByRole("article", { name: "Draft 2" });
  await expect(
    second.getByRole("button", { name: "Approve this version" }),
  ).toBeEnabled();
  await page.getByRole("tab", { name: "Interactions" }).click();
  const interactions = page.getByRole("tabpanel", { name: "Interactions" });
  const happened = interactions.getByRole("form", {
    name: "Record an interaction",
  });
  await happened.getByLabel("What happened").selectOption("opt_out");
  await happened.getByLabel("Happened on").fill("2026-01-06");
  await interactions
    .getByRole("button", { name: "Record interaction" })
    .click();
  await expect(
    page.getByText("Do not contact.", { exact: true }),
  ).toBeVisible();
  await presentable(page);
  await page.getByRole("tab", { name: "Drafts" }).click();
  await expect(
    second.getByRole("button", { name: "Approve this version" }),
  ).toBeDisabled();
  await expect(second).toContainText("The contact is marked do-not-contact.");

  // The link leads to the record, which shows the mark; it can be lifted.
  await page.getByRole("tab", { name: "Lead" }).click();
  await lead.getByRole("link", { name: "Ada Example" }).click();
  await expect(contact).toBeFocused();
  await expect(contact).toContainText("Do not contact since 2026-01-06");
  await contact
    .getByText("Lift do-not-contact", { exact: true })
    .first()
    .click();
  await contact.getByLabel("Decided on").fill("2026-02-01");
  await contact.getByLabel("Reason").fill("They wrote to us again.");
  // Lifted in another tab first: the text stays and does not mark again.
  const other = await page.context().newPage();
  await other.goto(page.url());
  const theirs = other.getByRole("article", { name: "Ada Example" });
  const decide = async (title: string) => {
    const form = theirs.getByRole("form", { name: title });
    if (!(await form.isVisible()))
      await theirs.getByText(title, { exact: true }).first().click();
    await form.getByLabel("Decided on").fill("2026-01-20");
    await form.getByLabel("Reason").fill("Theirs");
    await form.getByRole("button", { name: title }).click();
  };
  await decide("Lift do-not-contact");
  await expect(theirs).toContainText("Do-not-contact history (2)");
  await contact.getByRole("button", { name: "Lift do-not-contact" }).click();
  await expect(contact).toContainText("This changed since you started");
  await expect(contact.getByLabel("Reason")).toHaveValue(
    "They wrote to us again.",
  );
  await expect(
    contact.getByRole("button", { name: /^(Lift|Mark) do-not-contact$/ }),
  ).toHaveCount(0);
  await decide("Mark do-not-contact");
  await expect(theirs).toContainText("Do-not-contact history (3)");
  await other.close();
  await contact.getByRole("button", { name: "Discard my text" }).click();
  await page.reload();
  await contact
    .getByText("Lift do-not-contact", { exact: true })
    .first()
    .click();
  await contact.getByLabel("Decided on").fill("2026-02-01");
  await contact.getByLabel("Reason").fill("They wrote to us again.");
  await contact.getByRole("button", { name: "Lift do-not-contact" }).click();
  await expect(contact).toContainText("Do-not-contact history (4)");

  await page.getByRole("tab", { name: "Counts" }).click();
  const counts = page.getByRole("article", { name: "Invoice chasing" });
  await expect(counts).toContainText("1 of 1 (100%)");
  await expect(counts).toContainText("2026-01-05 to 2026-01-06");
  await presentable(page);
});

test("a new lead never moves to an opportunity the owner did not choose", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  const first = await validated(page, "Invoice chasing");
  const second = await validated(page, "Stock counting");
  await page.goto(`${slot.origin}/growth`);
  await page.getByRole("button", { name: "Add a company first" }).click();
  const form = page.getByRole("form", { name: "New company" });
  await page.getByText("New company", { exact: true }).click();
  await form.getByLabel("Company name").fill("Example Ltd");
  await form.getByLabel("Web domain").fill("example.com");
  await form.getByLabel("Source").fill("Its website");
  await form.getByRole("button", { name: "Add company" }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "Leads" }).click();
  await page.getByText("New lead", { exact: true }).click();
  const lead = page.getByRole("form", { name: "New lead" });
  const subject = lead.getByLabel("For the opportunity or venture");
  const signal = lead.getByRole("textbox", { name: "Buying signal" });
  const add = lead.getByRole("button", { name: "Add lead" });
  await subject.selectOption({ label: "Stock counting (opportunity)" });
  await lead
    .getByRole("combobox", { name: /^Company/ })
    .selectOption({ label: "Example Ltd (example.com)" });
  await signal.fill("They hire.");

  // The palette and a captured signal leave the typed lead as it is.
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("combobox").fill("outreach");
  await expect(
    palette.getByRole("option", { name: "Leads and outreach", selected: true }),
  ).toBeVisible();
  await palette.getByRole("combobox").press("Escape");
  await expect(signal).toBeFocused();
  await page.getByRole("button", { name: /^Capture a signal/ }).click();
  const capture = page.getByRole("dialog", { name: "Capture a signal" });
  await capture
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("They look for an accountant.");
  await capture.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(capture).toContainText("Captured in the project");
  await capture.getByRole("button", { name: "Close" }).click();
  await expect(signal).toHaveValue("They hire.");
  // Going to another page asks first.
  const asked: string[] = [];
  page.once("dialog", (question) => {
    asked.push(question.type());
    void question.dismiss();
  });
  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("combobox").fill("runs");
  await palette.getByRole("combobox").press("Enter");
  await expect.poll(() => asked).toEqual(["beforeunload"]);
  await expect(signal).toHaveValue("They hire.");

  await second.reopen();
  await add.click();
  await expect(lead).toContainText("The one you chose takes no leads now.");
  await expect(subject).toHaveValue("");
  await add.click();
  await expect(page.getByText("No leads yet.")).toBeVisible();

  // Nothing takes leads any more: the typed text stays.
  await subject.selectOption({ label: "Invoice chasing (opportunity)" });
  await first.reopen();
  await add.click();
  await expect(add).toBeDisabled();
  await expect(subject).toHaveValue("");
  await expect(signal).toHaveValue("They hire.");
  await expect(page.getByText("No leads yet.")).toBeVisible();
});

test("counts of nothing are N/A, and a missing lead says so", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  await validated(page, "Invoice chasing");
  await page.goto(`${slot.origin}/growth`);
  await page.getByRole("tab", { name: "Counts" }).click();
  const counts = page.getByRole("article", { name: "Invoice chasing" });
  await expect(counts.getByText("N/A")).toHaveCount(9);
  await expect(counts).not.toContainText("%");

  await page.goto(`${slot.origin}/growth/${crypto.randomUUID()}`);
  await expect(page.getByRole("alert").first()).toContainText(
    "not available in this project",
  );
  await accessible(page);

  await page.route("**/api/growth?*", (route) => route.abort());
  await page.goto(`${slot.origin}/growth`);
  await expect(page.getByText("could not complete the request")).toBeVisible();
  await page.unroute("**/api/growth?*");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("No leads yet.")).toBeVisible();
});

test("the same person entered twice is refused, and a namesake warned about", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  const { leadId, contacts, act } = await entered(page, "", [
    {},
    { name: "Bo Example", email: "bo@example.com" },
  ]);
  await act("mark", {
    id: crypto.randomUUID(),
    companyId: null,
    contactId: contacts[0],
    decision: "marked",
    expectedSeq: 0,
    decidedOn: "2026-01-03",
    reason: "They asked for it.",
  });
  await page.goto(`${slot.origin}/growth?tab=companies`);
  const company = page.getByRole("article", { name: "Example Ltd" });
  await company.getByText("New contact", { exact: true }).click();
  const form = company.getByRole("form", { name: "New contact at" });
  await form.getByLabel("Contact name").fill("Example, Ada");
  await form.getByLabel("Public professional").fill("social.example/ada");
  await form.getByLabel("Source").fill("A search");
  const add = form.getByRole("button", { name: "Add contact" });
  await add.click();
  await expect(form.getByRole("alert")).toContainText(
    "has a contact of this name already",
  );
  const existing = form.getByRole("link", {
    name: "Ada Example (ada@example.com)",
  });
  await expect(form.getByRole("listitem")).toContainText("do not contact");
  await presentable(page);
  await existing.click();
  await expect(
    company.getByRole("article", { name: "Ada Example" }),
  ).toBeFocused();

  // A tick is about the one listed, and not about the next.
  const other = form.getByLabel("This is someone else with the same name");
  await other.check();
  await form.getByLabel("Contact name").fill("Bo Example");
  await add.click();
  await expect(form.getByRole("listitem")).toContainText("bo@example.com");
  await expect(other).not.toBeChecked();
  await form.getByLabel("Contact name").fill("Example, Ada");
  await add.click();
  await expect(existing).toBeVisible();
  await expect(other).not.toBeChecked();
  await other.check();
  await add.click();
  const second = company.getByRole("article", { name: "Example, Ada" });
  await expect(second).toContainText("Check first.");
  await expect(form.getByRole("checkbox")).toHaveCount(0);

  // The choice of two tells them apart, and the lead says it too.
  await page.goto(`${slot.origin}/growth/${leadId}`);
  const choose = page.getByRole("form", { name: "Choose the contact" });
  const select = choose.getByRole("combobox");
  await expect(select.getByRole("option")).toHaveText([
    "Choose…",
    "Ada Example (ada@example.com), do not contact",
    "Bo Example (bo@example.com)",
    "Example, Ada (social.example/ada), same name as a do-not-contact one",
  ]);
  await select.selectOption({ index: 3 });
  await choose.getByRole("button", { name: "Set contact" }).click();
  await expect(
    page.getByRole("heading", { name: "Example, Ada, Example Ltd" }),
  ).toBeVisible();
  await expect(page.getByText("Check first.")).toBeVisible();
  await presentable(page);
  await page.goto(`${slot.origin}/growth`);
  await expect(page.getByRole("row").last()).toContainText(
    "Check: same name as a do-not-contact one",
  );
});

test("owner chooses between two contacts of one name", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  const { leadId } = await entered(page, "", [
    {},
    { email: "ada.two@example.com" },
  ]);
  await page.goto(`${slot.origin}/growth/${leadId}`);
  const choose = page.getByRole("form", { name: "Choose the contact" });
  await choose
    .getByRole("combobox")
    .selectOption({ label: "Ada Example (ada.two@example.com)" });
  await choose.getByRole("button", { name: "Set contact" }).click();
  await expect(page.getByRole("tabpanel", { name: "Lead" })).toContainText(
    "Ada Example, role unknown (ada.two@example.com)",
  );
  await expect(page.getByText("Check first.")).toHaveCount(0);
});

test("a lead who wrote first converts, and a wrong record is corrected", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  const { leadId } = await entered(page);
  await page.goto(`${slot.origin}/growth/${leadId}`);
  const lead = page.getByRole("tabpanel", { name: "Lead" });
  const moveTo = async (stage: string, label: string) => {
    await page.getByRole("tab", { name: "Lead" }).click();
    await lead.getByLabel("New stage").selectOption(stage);
    await lead.getByRole("button", { name: "Change stage" }).click();
    await expect(
      lead.getByRole("heading", { name: `Stage: ${label}` }),
    ).toBeVisible();
  };
  const panel = page.getByRole("tabpanel", { name: "Interactions" });
  const record = async (type: string, day: string) => {
    await page.getByRole("tab", { name: "Interactions" }).click();
    const form = panel.getByRole("form", { name: "Record an interaction" });
    await form.getByLabel("What happened").selectOption(type);
    await form.getByLabel("Happened on").fill(day);
    await form.getByRole("button", { name: "Record interaction" }).click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  };
  await moveTo("qualified", "Qualified");
  await expect(
    lead.getByRole("option", { name: "Replied (needs a record that they" }),
  ).toBeAttached();
  await record("inquiry", "2026-01-02");
  await moveTo("replied", "Replied");
  await record("conversion", "2026-01-09");
  await moveTo("converted", "Converted");
  await expect(lead.getByText("Converted is the last stage.")).toBeVisible();

  // The conversion was a mistake: it stays readable and no longer counts.
  await page.getByRole("tab", { name: "Interactions" }).click();
  const item = panel.getByRole("listitem").filter({ hasText: "2026-01-09" });
  await item.getByText("Correct", { exact: true }).click();
  await item.getByLabel("What is right").selectOption("none");
  await item.getByLabel("Reason for the correction").fill("Another customer.");
  await presentable(page);
  const elsewhere = await page.context().newPage();
  await elsewhere.goto(page.url());
  await elsewhere.getByRole("tab", { name: "Interactions" }).click();
  const stale = elsewhere
    .getByRole("tabpanel", { name: "Interactions" })
    .getByRole("listitem")
    .filter({ hasText: "2026-01-09" });
  await stale.getByText("Correct", { exact: true }).click();
  await stale.getByLabel("Reason for the correction").fill("Typed elsewhere.");
  await item.getByRole("button", { name: "Save", exact: true }).click();
  const corrected = panel
    .getByRole("listitem")
    .filter({ hasText: "Corrected (1)" });
  await expect(corrected).toBeVisible();
  // What was typed in another tab meanwhile stays there until discarded.
  await stale.getByRole("button", { name: "Save", exact: true }).click();
  await expect(elsewhere.getByText("Saved.")).toHaveCount(0);
  await expect(stale.getByLabel("Reason for the correction")).toHaveValue(
    "Typed elsewhere.",
  );
  await expect(stale.getByRole("alert").first()).toContainText(
    "This changed since you started",
  );
  await stale.getByRole("button", { name: "Discard my changes" }).click();
  await expect(stale.getByText("Correct", { exact: true })).toHaveCount(0);
  await elsewhere.close();
  await corrected.getByText("Corrected (1)").click();
  await expect(corrected).toContainText("Did not happen");
  await expect(corrected).toContainText("2026-01-09: Conversion");
  await expect(corrected).toContainText("Reason: Another customer.");
  await expect(corrected.getByText("Correct", { exact: true })).toHaveCount(0);
  await presentable(page);

  // Reopened, the lead does not advance on what happened before.
  await moveTo("closed", "Closed");
  await moveTo("qualified", "Qualified");
  await expect(lead.getByText("This lead was reopened.")).toBeVisible();
  await lead.getByLabel("New stage").selectOption("replied");
  await lead.getByRole("button", { name: "Change stage" }).click();
  await expect(lead.getByRole("alert")).toContainText(
    "needs a recorded interaction first",
  );

  await page.goto(`${slot.origin}/growth`);
  await page.getByRole("tab", { name: "Counts" }).click();
  const counts = page.getByRole("article", { name: "Invoice chasing" });
  const fact = (name: string) =>
    counts
      .locator("dl > div")
      .filter({ hasText: name })
      .getByRole("definition");
  await expect(fact("Wrote first, of leads")).toHaveText("1 of 1 (100%)");
  await expect(fact("Converted, of those who wrote first")).toHaveText(
    "0 of 1 (0%)",
  );
  await expect(fact("Contacted by you first")).toHaveText("0 of 1 (0%)");
});

test("typed text on a lead of another project stays through palette and capture", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  const id = crypto.randomUUID();
  await send(page, "/api/projects", { id, name: "Second project" });
  const query = `?project=${id}`;
  const { leadId } = await entered(page, query);
  await page.goto(`${slot.origin}/growth/${leadId}${query}`);
  await page.getByRole("tab", { name: "Drafts" }).click();
  const message = page
    .getByRole("form", { name: "New draft" })
    .getByRole("textbox", { name: "Message" });
  await message.fill("Hello Ada");
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("combobox").press("Escape");
  await expect(message).toBeFocused();

  await page.getByRole("button", { name: /^Capture a signal/ }).click();
  const capture = page.getByRole("dialog", { name: "Capture a signal" });
  await capture
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("They look for an accountant.");
  await capture.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(capture).toContainText(
    "Captured in the project “Second project”.",
  );
  await capture.getByRole("button", { name: "Close" }).click();
  await expect(message).toHaveValue("Hello Ada");

  const asked: string[] = [];
  page.once("dialog", (question) => {
    asked.push(question.type());
    void question.dismiss();
  });
  await page.keyboard.press("ControlOrMeta+k");
  await palette.getByRole("combobox").fill("runs");
  await palette.getByRole("combobox").press("Enter");
  await expect.poll(() => asked).toEqual(["beforeunload"]);
  await expect(message).toHaveValue("Hello Ada");
  await expect(page).toHaveURL(new RegExp(`/growth/${leadId}`));
});

test("a lead whose answer was lost can be cleared for a new entry", async ({
  page,
  slot,
}) => {
  await signIn(page, slot);
  await entered(page);
  await page.goto(`${slot.origin}/growth`);
  await page.getByText("New lead", { exact: true }).click();
  const form = page.getByRole("form", { name: "New lead" });
  const subject = form.getByLabel("For the opportunity or venture");
  const company = form.getByRole("combobox", { name: /^Company/ });
  const signal = form.getByRole("textbox", { name: "Buying signal" });
  const add = form.getByRole("button", { name: "Add lead" });
  const fill = async (text: string) => {
    await subject.selectOption({ label: "Invoice chasing (opportunity)" });
    await company.selectOption({ label: "Example Ltd (example.com)" });
    await signal.fill(text);
  };
  await fill("First");
  // The lead is saved, but the page never hears of it.
  await page.route("**/api/growth/actions?*", async (route) => {
    await route.fetch();
    await route.abort();
  });
  await add.click();
  await expect(form.getByRole("alert")).toContainText("could not complete");
  await page.unroute("**/api/growth/actions?*");
  const rows = page.getByRole("table").getByRole("row");
  await expect(rows).toHaveCount(3);

  await signal.fill("Changed");
  await add.click();
  await expect(form.getByRole("alert")).toContainText("different content");
  await expect(signal).toHaveValue("Changed");
  await form.getByRole("button", { name: "Clear and start a new" }).click();
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(signal).toHaveValue("");
  await expect(subject).toHaveValue("");
  await expect(company).toHaveValue("");
  await fill("Second");
  await add.click();
  await expect(rows).toHaveCount(4);
  await expect(signal).toHaveValue("");
});

test("a lead shows the labels of the name it shows", async ({ page, slot }) => {
  await signIn(page, slot);
  const { leadId } = await entered(page);
  // The labels are tested with the records; this adds them to what the page gets.
  const origin = {
    signalId: "signal",
    insightId: "insight",
    model: true,
    outside: true,
  };
  await page.route(/\/api\/growth(\/[^/?]+)?(\?|$)/, async (route) => {
    const response = await route.fetch();
    const found = (await response.json()) as {
      subject?: object;
      subjects?: object[];
    };
    await route.fulfill({
      response,
      json: {
        ...found,
        ...(found.subject && { subject: { ...found.subject, origin } }),
        ...(found.subjects && {
          subjects: found.subjects.map((item) => ({ ...item, origin })),
        }),
      },
    });
  });
  const words =
    "May contain a model’s words. From a captured signal, not verified.";
  await page.goto(`${slot.origin}/growth`);
  const leads = page.getByRole("tabpanel", { name: "Leads" });
  await expect(leads.getByRole("cell", { name: words })).toBeVisible();
  await leads.getByText("New lead", { exact: true }).click();
  await leads.getByLabel("For the opportunity or venture").selectOption({
    label:
      "Invoice chasing (opportunity; may contain a model’s words; from a captured signal, not verified)",
  });
  await presentable(page);
  await page.getByRole("tab", { name: "Counts" }).click();
  await expect(
    page.getByRole("article", { name: "Invoice chasing" }),
  ).toContainText(words.replace(". ", "."));

  await page.goto(`${slot.origin}/growth/${leadId}`);
  await expect(
    page.getByRole("tabpanel", { name: "Lead" }).getByText(`${words} It goes`),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "an insight of this signal" }),
  ).toHaveAttribute("href", /^\/signals\/signal/);
  await presentable(page);
});
