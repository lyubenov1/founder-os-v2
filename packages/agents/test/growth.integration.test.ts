import { randomUUID } from "node:crypto";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGrowthStore, type GrowthStore } from "../src/growth.js";
import { createOpportunityStore } from "../src/opportunities.js";
import { createProjectStore } from "../src/projects.js";
import { storedOpportunity } from "./venture-fixtures.js";

/* All companies, people and addresses here are synthetic. */

let pool: pg.Pool;
let store: GrowthStore;
let projects: ReturnType<typeof createProjectStore>;
let opportunities: ReturnType<typeof createOpportunityStore>;
let drop: () => Promise<void>;
const workspaceId = randomUUID();
const other = randomUUID();
let project: string;
let opportunityId: string;

const refused = (reason: string) => ({ status: "rejected", reason });
const ok = expect.objectContaining({ status: "ok" }) as unknown;
const KEPT = { code: "23001" };

async function newProject(id = randomUUID()) {
  await projects.createProject({ id, workspaceId, name: id });
  return id;
}

const companyFields = {
  name: "Example Ltd",
  domain: "example.com",
  profile: "",
  source: "Its website",
};
const contactFields = {
  name: "Ada Example",
  role: "Head of finance",
  email: "ada@example.com",
  profile: "",
  source: "Its team page",
};
const leadFields = {
  buyingSignal: "They look for an invoicing tool.",
  signalSource: "Their job advert",
  observedOn: "2026-01-02",
  criteria: "Sends 100 invoices a month",
  confidence: null,
  fit: "",
};
const text = { channel: "email", subject: "Invoices", body: "Hello Ada" };

async function newCompany(fields: object = {}, projectId = project) {
  const id = randomUUID();
  const sent = { id, fields: { ...companyFields, ...fields } };
  expect(await store.addCompany(projectId, sent)).toEqual(ok);
  return id;
}

async function newContact(
  companyId: string,
  fields: object = {},
  projectId = project,
) {
  const id = randomUUID();
  const sent = {
    id,
    companyId,
    otherThan: [],
    fields: { ...contactFields, ...fields },
  };
  expect(await store.addContact(projectId, sent)).toEqual(ok);
  return id;
}

async function newLead(
  companyId: string,
  contactId: string | null,
  projectId = project,
  subject = opportunityId,
) {
  const id = randomUUID();
  expect(
    await store.addLead(projectId, {
      id,
      companyId,
      contactId,
      opportunityId: subject,
      fields: leadFields,
    }),
  ).toEqual(ok);
  return id;
}

async function newDraft(leadId: string, fields: object = {}) {
  const id = randomUUID();
  const sent = { id, leadRevision: 1, fields: { ...text, ...fields } };
  expect(await store.addDraft(project, leadId, sent)).toEqual(ok);
  return id;
}

/** A lead with a contact and one draft that is not approved. */
async function prepared() {
  const companyId = await newCompany();
  const contactId = await newContact(companyId);
  const leadId = await newLead(companyId, contactId);
  return { companyId, contactId, leadId, draftId: await newDraft(leadId) };
}

const approve = (leadId: string, draftId: string, change: object = {}) =>
  store.approve(project, leadId, {
    draftId,
    version: 1,
    channel: "email",
    recipient: "ada@example.com",
    ...change,
  });

const record = async (leadId: string, type: string, change: object = {}) =>
  store.record(project, leadId, {
    contactId: (await store.getLead(project, leadId))?.contact?.id ?? null,
    id: randomUUID(),
    type,
    occurredOn: "2026-01-05",
    note: "",
    draftId: null,
    draftVersion: null,
    ...change,
  });

const sent = (leadId: string, draftId: string, draftVersion = 1) =>
  record(leadId, "sent", { draftId, draftVersion });

const mark = (
  target: { companyId?: string; contactId?: string },
  action = "marked",
  expectedSeq = 0,
  projectId = project,
) =>
  store.mark(projectId, {
    id: randomUUID(),
    companyId: null,
    contactId: null,
    ...target,
    decision: action,
    expectedSeq,
    decidedOn: "2026-01-03",
    reason: "They asked for it.",
  });

const correct = async (
  leadId: string,
  interactionId: string,
  happened: object | null,
  expectedSeq = 0,
) =>
  store.correct(project, leadId, {
    interactionId,
    expectedSeq,
    contactId: (await store.getLead(project, leadId))?.contact?.id ?? null,
    happened,
    reason: "Typed in the wrong lead.",
  });

const happened = (type: string, occurredOn = "2026-01-05") => ({
  type,
  occurredOn,
  note: "",
});

const move = (leadId: string, to: string, expectedMove: number) =>
  store.moveLead(project, leadId, { to, expectedMove, note: "" });

const lead = async (id: string) => (await store.getLead(project, id))!;

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-growth",
    max: 10,
  });
  await runMigrations(pool);
  const db = createDatabase(pool);
  store = createGrowthStore(db);
  opportunities = createOpportunityStore(db);
  projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspaceId);
  if (registered.status !== "registered") throw new Error(registered.reason);
  await newProject(other);
});

beforeEach(async () => {
  project = await newProject();
  opportunityId = await storedOpportunity(pool, project);
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

describe("companies and contacts", () => {
  it("are found again by their normalised identifier", async () => {
    const id = await newCompany({ profile: "social.example/co/example" });
    const again = (fields: object) =>
      store.addCompany(project, {
        id: randomUUID(),
        fields: { ...companyFields, ...fields },
      });
    const duplicate = { ...refused("duplicate"), existingId: id };
    expect(await again({ domain: "https://WWW.Example.com/about" })).toEqual(
      duplicate,
    );
    expect(
      await again({
        domain: "",
        profile: "https://www.social.example/co/Example/?utm_source=x",
      }),
    ).toEqual(duplicate);
    const contactId = await newContact(id);
    const elsewhere = await newCompany({ domain: "example.org" });
    expect(
      await store.addContact(project, {
        id: randomUUID(),
        companyId: elsewhere,
        otherThan: [],
        fields: { ...contactFields, name: "A.", email: "ADA@example.com" },
      }),
    ).toEqual({ ...refused("duplicate"), existingId: contactId });
    // Another project has its own records.
    await newCompany({}, other);
  });

  it("are one when entered twice at the same moment", async () => {
    const add = () =>
      store.addCompany(project, { id: randomUUID(), fields: companyFields });
    const both = await Promise.all([add(), add()]);
    const [company] = (await store.overview(project)).companies;
    expect(both).toContainEqual({ status: "ok", id: company!.id });
    expect(both).toContainEqual({
      ...refused("duplicate"),
      existingId: company!.id,
    });

    const person = () =>
      store.addContact(project, {
        id: randomUUID(),
        companyId: company!.id,
        otherThan: [],
        fields: contactFields,
      });
    const people = await Promise.all([person(), person()]);
    expect(people.map((r) => r.status).sort()).toEqual(["ok", "rejected"]);
    expect((await store.overview(project)).contacts).toHaveLength(1);
  });

  it("answer a repeated request, and refuse a changed one", async () => {
    const request = { id: randomUUID(), fields: companyFields };
    const add = () => store.addCompany(project, request);
    expect(await Promise.all([add(), add()])).toEqual([ok, ok]);
    expect(
      await store.addCompany(project, {
        ...request,
        fields: { ...companyFields, name: "Other" },
      }),
    ).toEqual(refused("already_added"));
    expect(await store.addCompany(other, request)).toEqual(refused("conflict"));
  });

  it("tell pages apart by their query, and keep the letters of an address", async () => {
    const companyId = await newCompany();
    const page = (user: string) => ({
      name: user,
      email: "",
      profile: `social.example/find?user=${user}`,
    });
    await newContact(companyId, page("Ada"));
    await newContact(companyId, page("Bo"));
    const { contacts } = await store.overview(project);
    expect(contacts.map((contact) => contact.profile)).toEqual([
      "social.example/find?user=Ada",
      "social.example/find?user=Bo",
    ]);
    // Long once encoded, and still editable.
    const encoded = page("字".repeat(90));
    const id = await newContact(companyId, encoded);
    const { profile } = (await store.overview(project)).contacts.find(
      (contact) => contact.id === id,
    )!;
    expect(profile!.length).toBeGreaterThan(500);
    expect(
      await store.editContact(project, {
        id,
        expectedRevision: 1,
        fields: { ...contactFields, email: "", profile, role: "" },
      }),
    ).toEqual(ok);
    // Its small form has a letter that no address can hold.
    const dotted = { ...contactFields, email: "İpek@example.com" };
    expect(
      await store.addContact(project, {
        id: randomUUID(),
        companyId,
        otherThan: [],
        fields: dotted,
      }),
    ).toEqual(refused("invalid_input"));
    const long = { ...contactFields, ...page("字".repeat(400)) };
    expect(
      await store.addContact(project, {
        id: randomUUID(),
        companyId,
        otherThan: [],
        fields: long,
      }),
    ).toEqual(refused("invalid_input"));
  });

  it("need an identifier and a source, and take no other field", async () => {
    for (const fields of [
      { domain: "" },
      { domain: "not a domain" },
      { source: "" },
      { name: "" },
      { religion: "x" },
    ]) {
      expect(
        await store.addCompany(project, {
          id: randomUUID(),
          fields: { ...companyFields, ...fields },
        }),
        JSON.stringify(fields),
      ).toEqual(refused("invalid_input"));
    }
  });

  it("keep an identifier, take a missing one, and refuse a taken one", async () => {
    const companyId = await newCompany();
    const first = await newContact(companyId, {
      profile: "social.example/ada",
    });
    const second = await newContact(companyId, {
      name: "Bo",
      email: "bo@example.com",
    });
    const edit = (id: string, expectedRevision: number, fields: object) =>
      store.editContact(project, {
        id,
        expectedRevision,
        fields: { ...contactFields, ...fields },
      });
    const bo = { email: "bo@example.com" };
    expect(await edit(second, 1, { email: "new@example.com" })).toEqual(
      refused("identifier_fixed"),
    );
    expect(
      await edit(second, 1, { email: "", profile: "social.example/bo" }),
    ).toEqual(refused("identifier_fixed"));
    expect(
      await edit(second, 1, { ...bo, profile: "social.example/ada" }),
    ).toEqual({ ...refused("duplicate"), existingId: first });
    const twice = await Promise.all([
      edit(second, 1, { ...bo, profile: "social.example/bo", role: "" }),
      edit(second, 1, { ...bo, profile: "social.example/bo", role: "CFO" }),
    ]);
    expect(twice).toContainEqual({ status: "ok" });
    expect(twice).toContainEqual(refused("stale"));
    for (const statement of [
      "UPDATE growth_contacts SET email = 'x@example.com' WHERE id = $1",
      "UPDATE growth_contacts SET profile = NULL WHERE id = $1",
    ]) {
      await expect(pool.query(statement, [second])).rejects.toMatchObject(KEPT);
    }
  });
});

describe("leads", () => {
  it("link a validated opportunity, a company and its own contact", async () => {
    const companyId = await newCompany();
    const contactId = await newContact(companyId);
    const elsewhere = await newCompany({ domain: "example.org" });
    const add = (change: object) =>
      store.addLead(project, {
        id: randomUUID(),
        companyId,
        contactId,
        opportunityId,
        fields: leadFields,
        ...change,
      });
    const early = await storedOpportunity(pool, project, "validating");
    expect(await add({ opportunityId: early })).toEqual(refused("not_allowed"));
    expect(await add({ companyId: elsewhere })).toEqual(refused("not_found"));
    const id = randomUUID();
    expect(await Promise.all([add({ id }), add({ id })])).toEqual([ok, ok]);
    expect(await add({ id, contactId: null })).toEqual(refused("conflict"));
    expect(await lead(id)).toMatchObject({
      stage: "new",
      targets: ["qualified", "closed"],
      company: { id: companyId },
      contact: { id: contactId },
      subject: {
        id: opportunityId,
        name: "Invoices",
        ventureId: null,
        modelOrigin: null,
      },
      fields: leadFields,
    });
    const insert = (company: string, subject: string) =>
      pool.query(
        `INSERT INTO growth_leads (id, project_id, company_id, contact_id, opportunity_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), project, company, contactId, subject],
      );
    await expect(insert(companyId, early)).rejects.toMatchObject(KEPT);
    await expect(insert(elsewhere, opportunityId)).rejects.toMatchObject({
      code: "23503",
    });
  });

  it("follow their opportunity when it becomes a venture", async () => {
    const companyId = await newCompany();
    const id = await newLead(companyId, null);
    expect(
      await opportunities.decide(project, opportunityId, {
        to: "venture",
        expectedDecision: 1,
        rationale: "It pays.",
      }),
    ).toEqual(ok);
    const { subject } = await lead(id);
    expect(subject.ventureId).not.toBeNull();
    await newLead(companyId, null);
    const { subjects } = await store.overview(project);
    expect(subjects).toMatchObject([
      { ventureId: subject.ventureId, takesLeads: true, counts: { leads: 2 } },
    ]);
  });

  it("keep every version of what was observed", async () => {
    const id = await newLead(await newCompany(), null);
    const edit = (fit: string) =>
      store.editLead(project, id, {
        expectedRevision: 1,
        fields: { ...leadFields, fit },
      });
    const both = await Promise.all([edit("A"), edit("B")]);
    expect(both).toContainEqual({ status: "ok" });
    expect(both).toContainEqual(refused("stale"));
    const { revisions, fields } = await lead(id);
    expect(revisions.map((r) => r.fields.fit)).toEqual(["", fields.fit]);
  });

  it("take a missing contact once, of the same company", async () => {
    const companyId = await newCompany();
    const id = await newLead(companyId, null);
    const contactId = await newContact(companyId);
    const second = await newContact(companyId, {
      name: "Bo",
      email: "bo@example.com",
    });
    const stranger = await newContact(
      await newCompany({ domain: "example.org" }),
      { email: "cy@example.org" },
    );
    const set = (to: string) =>
      store.setContact(project, id, { contactId: to });
    expect(await set(stranger)).toEqual(refused("not_found"));
    expect(await set(contactId)).toEqual({ status: "ok" });
    expect(await set(contactId)).toEqual({ status: "ok" });
    expect(await set(second)).toEqual(refused("not_allowed"));
    await expect(
      pool.query("UPDATE growth_leads SET contact_id = $1 WHERE id = $2", [
        second,
        id,
      ]),
    ).rejects.toMatchObject(KEPT);
  });

  it("move by the owner's decision, and only when the records show it", async () => {
    const { leadId, draftId } = await prepared();
    expect(await move(leadId, "contacted", 0)).toEqual(refused("not_allowed"));
    const both = await Promise.all([
      move(leadId, "qualified", 0),
      move(leadId, "closed", 0),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual(["ok", "rejected"]);
    // Either way the lead ends as qualified.
    let at = 1;
    if ((await lead(leadId)).stage === "closed") {
      expect(await move(leadId, "qualified", at++)).toEqual(ok);
    }
    const step = async (to: string) => {
      const result = await move(leadId, to, at);
      if (result.status === "ok") at += 1;
      return result;
    };
    expect(await step("draft_ready")).toEqual(refused("approval_required"));
    expect(await approve(leadId, draftId)).toEqual(ok);
    expect(await step("draft_ready")).toEqual(ok);
    expect(await step("contacted")).toEqual(refused("record_required"));
    expect(await sent(leadId, draftId)).toEqual(ok);
    // Recording something never moves the lead.
    expect((await lead(leadId)).stage).toBe("draft_ready");
    expect(await step("contacted")).toEqual(ok);
    expect(await step("replied")).toEqual(refused("record_required"));
    expect(await record(leadId, "positive_reply")).toEqual(ok);
    expect(await step("replied")).toEqual(ok);
    expect(await step("converted")).toEqual(refused("record_required"));
    expect(await record(leadId, "conversion")).toEqual(ok);
    expect(await step("converted")).toEqual(ok);
    const found = await lead(leadId);
    expect(found.targets).toEqual([]);
    expect(found.moves.slice(-4).map((m) => `${m.from} ${m.to}`)).toEqual([
      "qualified draft_ready",
      "draft_ready contacted",
      "contacted replied",
      "replied converted",
    ]);
  });

  it("cannot change stage in the database without a recorded move", async () => {
    const id = await newLead(await newCompany(), null);
    await expect(
      pool.query(
        "UPDATE growth_leads SET stage = 'converted', move_seq = 1 WHERE id = $1",
        [id],
      ),
    ).rejects.toMatchObject(KEPT);
    await expect(
      pool.query(
        "INSERT INTO growth_lead_moves (lead_id, seq, from_stage, to_stage, note) VALUES ($1, 1, 'new', 'converted', '')",
        [id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("outreach drafts", () => {
  it("need an observed signal and the current version of the lead", async () => {
    const leadId = await newLead(await newCompany(), null);
    await store.editLead(project, leadId, {
      expectedRevision: 1,
      fields: { ...leadFields, buyingSignal: "" },
    });
    const add = (leadRevision: number) =>
      store.addDraft(project, leadId, {
        id: randomUUID(),
        leadRevision,
        fields: text,
      });
    expect(await add(1)).toEqual(refused("stale"));
    expect(await add(2)).toEqual(refused("signal_required"));
  });

  it("are approved for one version, recipient and channel", async () => {
    const { leadId, draftId } = await prepared();
    for (const change of [
      { version: 2 },
      { recipient: "bo@example.com" },
      { channel: "web_form", recipient: "example.com" },
    ]) {
      expect(await approve(leadId, draftId, change)).toEqual(refused("stale"));
    }
    expect(await sent(leadId, draftId)).toEqual(refused("approval_required"));
    expect(await approve(leadId, draftId)).toEqual({ status: "ok" });
    expect(await approve(leadId, draftId)).toEqual({ status: "ok" });
    expect((await lead(leadId)).drafts).toMatchObject([
      { approved: true, recipient: "ada@example.com", leadRevision: 1 },
    ]);

    // An edit is a new version, and needs its own approval.
    const edit = {
      id: draftId,
      expectedVersion: 1,
      leadRevision: 1,
      fields: { ...text, body: "Hello again" },
    };
    expect(await store.editDraft(project, leadId, edit)).toEqual(ok);
    expect(await store.editDraft(project, leadId, edit)).toEqual(
      refused("stale"),
    );
    expect((await lead(leadId)).drafts).toMatchObject([
      { version: 2, approved: false, versions: [{ body: "Hello Ada" }, {}] },
    ]);
    expect(await sent(leadId, draftId, 1)).toEqual(refused("stale"));
    expect(await sent(leadId, draftId, 2)).toEqual(
      refused("approval_required"),
    );
    expect(await approve(leadId, draftId, { version: 2 })).toEqual(ok);
    expect(await sent(leadId, draftId, 2)).toEqual(ok);
    expect(await sent(leadId, draftId, 2)).toEqual(refused("already_sent"));
  });

  it("lose the approval when the recipient on record is another", async () => {
    const companyId = await newCompany({ profile: "social.example/co" });
    const leadId = await newLead(companyId, null);
    const profile = { channel: "profile", recipient: "social.example/co" };
    const draftId = await newDraft(leadId, { channel: "profile" });
    expect(await approve(leadId, draftId, profile)).toEqual(ok);
    const contactId = await newContact(companyId, {
      profile: "social.example/ada",
    });
    expect(await store.setContact(project, leadId, { contactId })).toEqual(ok);
    expect(await sent(leadId, draftId)).toEqual(refused("approval_required"));
    await expect(insertSent(leadId, draftId)).rejects.toMatchObject(KEPT);
    expect(
      await approve(leadId, draftId, {
        ...profile,
        recipient: "social.example/ada",
      }),
    ).toEqual(refused("not_allowed"));
  });

  it("cannot be approved without an address, or for a closed lead", async () => {
    const leadId = await newLead(await newCompany(), null);
    const draftId = await newDraft(leadId);
    expect(await approve(leadId, draftId)).toEqual(
      refused("recipient_missing"),
    );
    expect(await move(leadId, "closed", 0)).toEqual(ok);
    expect(await approve(leadId, draftId)).toEqual(refused("not_allowed"));
  });

  it("are approved and sent only as they are, in the database", async () => {
    const { leadId, draftId } = await prepared();
    for (const [version, channel, recipient] of [
      [1, "email", "bo@example.com"],
      [1, "web_form", "example.com"],
      [2, "email", "ada@example.com"],
    ] as const) {
      await expect(
        insertApproval(draftId, version, channel, recipient),
      ).rejects.toMatchObject(KEPT);
    }
    await expect(insertSent(leadId, draftId)).rejects.toMatchObject(KEPT);
  });
});

const insertApproval = (
  draftId: string,
  version = 1,
  channel = "email",
  recipient = "ada@example.com",
  source: Pick<pg.Pool, "query"> = pool,
) =>
  source.query(
    "INSERT INTO growth_approvals (draft_id, version, channel, recipient) VALUES ($1, $2, $3, $4)",
    [draftId, version, channel, recipient],
  );

const insertSent = (leadId: string, draftId: string) =>
  pool.query(
    `INSERT INTO growth_interactions (id, lead_id, type, occurred_on, note, draft_id, draft_version)
     VALUES ($1, $2, 'sent', '2026-01-05', '', $3, 1)`,
    [randomUUID(), leadId, draftId],
  );

describe("do-not-contact", () => {
  it.each(["companyId", "contactId"] as const)(
    "on a %s stops approvals and sent messages, in the store and the database",
    async (kind) => {
      const { leadId, draftId, ...ids } = await prepared();
      const target = { [kind]: ids[kind] };
      const second = await newDraft(leadId);
      expect(await approve(leadId, draftId)).toEqual(ok);
      expect(await move(leadId, "qualified", 0)).toEqual(ok);
      expect(await mark(target)).toEqual(ok);

      const blocked = refused("do_not_contact");
      expect(await approve(leadId, second)).toEqual(blocked);
      expect(await approve(leadId, draftId)).toEqual(blocked);
      expect(await sent(leadId, draftId)).toEqual(blocked);
      expect(await move(leadId, "draft_ready", 1)).toEqual(blocked);
      await expect(insertApproval(second)).rejects.toMatchObject(KEPT);
      await expect(insertSent(leadId, draftId)).rejects.toMatchObject(KEPT);

      // What was there stays readable, and answers can still be recorded.
      expect((await lead(leadId)).drafts).toHaveLength(2);
      expect(await record(leadId, "reply")).toEqual(ok);

      // Lifting is a decision of its own, and both stay.
      expect(await mark(target)).toEqual(refused("stale"));
      expect(await mark(target, "marked", 1)).toEqual(refused("not_allowed"));
      expect(await mark(target, "lifted", 1)).toEqual(ok);
      const found = await lead(leadId);
      const holder = kind === "companyId" ? found.company : found.contact!;
      expect(holder.doNotContact).toMatchObject({
        marked: false,
        seq: 2,
        history: [{ action: "marked" }, { action: "lifted" }],
      });
      expect(await sent(leadId, draftId)).toEqual(ok);
    },
  );

  it("holds at every stage", async () => {
    const { leadId, draftId, contactId } = await prepared();
    expect(await approve(leadId, draftId)).toEqual(ok);
    const next = await newDraft(leadId);
    const steps = [
      ["qualified", null],
      ["draft_ready", null],
      ["contacted", "sent"],
      ["replied", "reply"],
      ["converted", "conversion"],
    ] as const;
    let marks = 0;
    for (const [index, [to, needs]] of [["new", null], ...steps].entries()) {
      if (needs === "sent") expect(await sent(leadId, draftId)).toEqual(ok);
      else if (needs) expect(await record(leadId, needs)).toEqual(ok);
      if (index > 0) expect(await move(leadId, to!, index - 1)).toEqual(ok);
      expect(await mark({ contactId }, "marked", marks++)).toEqual(ok);
      expect(await approve(leadId, next), to!).toEqual(
        refused("do_not_contact"),
      );
      await expect(insertApproval(next), to!).rejects.toMatchObject(KEPT);
      expect(await mark({ contactId }, "lifted", marks++)).toEqual(ok);
    }
  });

  it("wins over an approval or a sent message that waits for it", async () => {
    const { leadId, draftId, companyId, contactId } = await prepared();
    for (const target of [{ companyId }, { contactId }]) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO growth_marks (id, company_id, contact_id, seq, action, reason, decided_on)
           VALUES ($1, $2, $3, 1, 'marked', 'x', '2026-01-03')`,
          [
            randomUUID(),
            "companyId" in target ? companyId : null,
            "contactId" in target ? contactId : null,
          ],
        );
        const waiting = [approve(leadId, draftId), insertApproval(draftId)];
        const settled = Promise.allSettled(waiting);
        // Both wait for the mark instead of reading around it.
        expect(
          await Promise.race([
            settled,
            new Promise((resolve) => setTimeout(() => resolve("waits"), 300)),
          ]),
        ).toBe("waits");
        await client.query("COMMIT");
        expect(await settled).toEqual([
          { status: "fulfilled", value: refused("do_not_contact") },
          {
            status: "rejected",
            reason: expect.objectContaining(KEPT) as unknown,
          },
        ]);
      } finally {
        client.release();
      }
      expect(await mark(target, "lifted", 1)).toEqual(ok);
    }
  });

  it("waits for an approval already being recorded, and then holds", async () => {
    const { leadId, draftId, contactId } = await prepared();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await insertApproval(draftId, 1, "email", "ada@example.com", client);
      const marking = mark({ contactId });
      expect(
        await Promise.race([
          marking,
          new Promise((resolve) => setTimeout(() => resolve("waits"), 300)),
        ]),
      ).toBe("waits");
      await client.query("COMMIT");
      expect(await marking).toEqual(ok);
    } finally {
      client.release();
    }
    expect(await sent(leadId, draftId)).toEqual(refused("do_not_contact"));
  });

  it("is never followed by a sent message, whichever comes first", async () => {
    const companyId = await newCompany();
    for (let round = 0; round < 8; round += 1) {
      const contactId = await newContact(companyId, {
        name: `Person ${round}`,
        email: `p${round}@example.com`,
      });
      const leadId = await newLead(companyId, contactId);
      const draftId = await newDraft(leadId);
      const recipient = `p${round}@example.com`;
      expect(await approve(leadId, draftId, { recipient })).toEqual(ok);
      const [message, marked] = await Promise.all([
        sent(leadId, draftId),
        mark({ contactId }),
      ]);
      expect(marked).toEqual(ok);
      expect([
        JSON.stringify({ status: "ok" }),
        JSON.stringify(refused("do_not_contact")),
      ]).toContain(JSON.stringify(message));
      const next = await newDraft(leadId);
      expect(await approve(leadId, next, { recipient })).toEqual(
        refused("do_not_contact"),
      );
    }
  });

  it("is set by an opt-out together with its record", async () => {
    const { leadId, draftId, contactId } = await prepared();
    expect(await approve(leadId, draftId)).toEqual(ok);
    const id = randomUUID();
    const optOut = () => record(leadId, "opt_out", { id });
    expect(await Promise.all([optOut(), optOut()])).toEqual([ok, ok]);
    const found = await lead(leadId);
    expect(found.interactions).toHaveLength(1);
    expect(found.company.doNotContact.marked).toBe(false);
    expect(found.contact!.doNotContact).toMatchObject({
      marked: true,
      history: [{ decidedOn: "2026-01-05" }],
    });
    expect(await sent(leadId, draftId)).toEqual(refused("do_not_contact"));
    // Another opt-out is recorded; the mark is there already.
    expect(await record(leadId, "opt_out")).toEqual(ok);
    expect((await lead(leadId)).contact!.doNotContact.seq).toBe(1);
    // The contact's other leads are covered too.
    const second = await newLead(found.company.id, contactId);
    expect(await approve(second, await newDraft(second))).toEqual(
      refused("do_not_contact"),
    );
  });

  it("is set on the company when the lead that opted out has no contact", async () => {
    const companyId = await newCompany();
    const leadId = await newLead(companyId, null);
    expect(await record(leadId, "opt_out")).toEqual(ok);
    expect((await lead(leadId)).company.doNotContact.marked).toBe(true);
    // Contacts entered later are covered.
    const later = await newLead(companyId, await newContact(companyId));
    expect(await approve(later, await newDraft(later))).toEqual(
      refused("do_not_contact"),
    );
  });

  it("is not set on another target than the owner saw", async () => {
    const companyId = await newCompany();
    const leadId = await newLead(companyId, null);
    const contactId = await newContact(companyId);
    expect(await store.setContact(project, leadId, { contactId })).toEqual(ok);
    expect(await record(leadId, "opt_out", { contactId: null })).toEqual(
      refused("stale"),
    );
    expect((await lead(leadId)).interactions).toEqual([]);
  });

  it("leaves no opt-out behind when the mark cannot be written", async () => {
    const { leadId, contactId } = await prepared();
    await pool.query(
      `ALTER TABLE growth_marks ADD CONSTRAINT test_refuses CHECK (contact_id <> '${contactId}')`,
    );
    try {
      await expect(record(leadId, "opt_out")).rejects.toThrow();
    } finally {
      await pool.query("ALTER TABLE growth_marks DROP CONSTRAINT test_refuses");
    }
    expect((await lead(leadId)).interactions).toEqual([]);
  });
});

describe("a contact with the name of another at the company", () => {
  const again = (companyId: string, otherThan: string[], fields: object = {}) =>
    store.addContact(project, {
      id: randomUUID(),
      companyId,
      otherThan,
      fields: {
        ...contactFields,
        email: "",
        profile: "social.example/ada",
        ...fields,
      },
    });
  const possible = (...existingIds: string[]) => ({
    ...refused("possible_duplicate"),
    existingIds,
  });

  it("is refused until the owner says that it is someone else", async () => {
    const companyId = await newCompany();
    const contactId = await newContact(companyId);
    expect(await mark({ contactId })).toEqual(ok);
    const name = { name: "EXAMPLE, Ada" };
    expect(await again(companyId, [], name)).toEqual(possible(contactId));
    expect(await again(companyId, [randomUUID()])).toEqual(possible(contactId));
    expect((await store.overview(project)).contacts).toHaveLength(1);

    // At another company it is not compared.
    const elsewhere = await newCompany({ domain: "example.org" });
    expect(
      await again(elsewhere, [], { profile: "social.example/other" }),
    ).toEqual(ok);

    // The same identifier stays a duplicate, whatever the owner says.
    expect(
      await again(companyId, [contactId], { email: "ada@example.com" }),
    ).toEqual({ ...refused("duplicate"), existingId: contactId });
    expect(await again(companyId, [contactId])).toEqual(ok);
    const { contacts } = await store.overview(project);
    expect(
      contacts
        .filter((person) => person.companyId === companyId)
        .map((person) => [person.id === contactId, person.markedNamesake])
        .sort(),
    ).toEqual([
      [false, true],
      [true, false],
    ]);
    // A third one names both.
    const third = await again(companyId, [contactId], {
      profile: "social.example/third",
    });
    expect(third).toMatchObject(refused("possible_duplicate"));
  });

  it("is seen when both are entered at the same moment", async () => {
    const companyId = await newCompany();
    const both = await Promise.all([
      again(companyId, []),
      again(companyId, [], { profile: "", email: "ada@example.com" }),
    ]);
    const [kept] = (await store.overview(project)).contacts;
    expect(both).toContainEqual({ status: "ok", id: kept!.id });
    expect(both).toContainEqual(possible(kept!.id));
  });

  it("can be the same one, which takes the identifier and keeps its mark", async () => {
    const { companyId, contactId, leadId } = await prepared();
    expect(await mark({ contactId })).toEqual(ok);
    expect(await again(companyId, [])).toEqual(possible(contactId));
    const profile = "social.example/ada";
    expect(
      await store.editContact(project, {
        id: contactId,
        expectedRevision: 1,
        fields: { ...contactFields, profile },
      }),
    ).toEqual(ok);
    const draftId = await newDraft(leadId, { channel: "profile" });
    expect(
      await approve(leadId, draftId, {
        channel: "profile",
        recipient: profile,
      }),
    ).toEqual(refused("do_not_contact"));
    expect(await again(companyId, [contactId])).toEqual({
      ...refused("duplicate"),
      existingId: contactId,
    });
  });
});

describe("corrections", () => {
  it("keep what was recorded, and the last one holds", async () => {
    const { leadId } = await prepared();
    const id = randomUUID();
    await record(leadId, "reply", { id, note: "Said yes" });
    const both = await Promise.all([
      correct(leadId, id, happened("meeting", "2026-01-04")),
      correct(leadId, id, happened("positive_reply")),
    ]);
    expect(both).toContainEqual(ok);
    expect(both).toContainEqual(refused("stale"));
    expect(
      await correct(leadId, id, happened("reply", "2999-01-01"), 1),
    ).toEqual(refused("future_date"));
    expect(await correct(leadId, id, null, 1)).toEqual(ok);
    // That it did not happen is final, in the database too.
    expect(await correct(leadId, id, happened("reply"), 2)).toEqual(
      refused("not_allowed"),
    );
    await expect(
      pool.query(
        "INSERT INTO growth_corrections (interaction_id, seq, note, reason) VALUES ($1, 3, '', 'x')",
        [id],
      ),
    ).rejects.toMatchObject(KEPT);
    expect((await lead(leadId)).interactions).toMatchObject([
      {
        id,
        type: null,
        occurredOn: null,
        recorded: { type: "reply", occurredOn: "2026-01-05", note: "Said yes" },
        corrections: [{ seq: 1 }, { seq: 2, type: null }],
      },
    ]);
  });

  it("leave a sent message one, of the same draft", async () => {
    const { leadId, draftId } = await prepared();
    await approve(leadId, draftId);
    const [message, reply] = [randomUUID(), randomUUID()];
    await record(leadId, "sent", { id: message, draftId, draftVersion: 1 });
    await record(leadId, "reply", { id: reply });
    const no = refused("not_allowed");
    expect(await correct(leadId, message, happened("reply"))).toEqual(no);
    expect(await correct(leadId, reply, happened("sent"))).toEqual(no);
    for (const [id, type] of [
      [message, "reply"],
      [reply, "sent"],
    ]) {
      await expect(
        pool.query(
          "INSERT INTO growth_corrections (interaction_id, seq, type, occurred_on, note, reason) VALUES ($1, 1, $2, '2026-01-05', '', 'x')",
          [id, type],
        ),
      ).rejects.toMatchObject(KEPT);
    }
    expect(await correct(leadId, message, null)).toEqual(ok);
    // The approval was used; sending needs a new version.
    expect(await sent(leadId, draftId)).toEqual(refused("already_sent"));
  });

  it("decide what counts and what a stage can rest on", async () => {
    const { leadId, draftId } = await prepared();
    await approve(leadId, draftId);
    await move(leadId, "qualified", 0);
    await move(leadId, "draft_ready", 1);
    const [message, reply, conversion] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    await record(leadId, "sent", { id: message, draftId, draftVersion: 1 });
    await move(leadId, "contacted", 2);
    await record(leadId, "meeting", { id: reply });
    expect(await move(leadId, "replied", 3)).toEqual(
      refused("record_required"),
    );
    await correct(leadId, reply, happened("reply"));
    expect(await move(leadId, "replied", 3)).toEqual(ok);
    await record(leadId, "conversion", { id: conversion });
    expect(await move(leadId, "converted", 4)).toEqual(ok);
    const counts = async () =>
      (await store.overview(project)).subjects[0]!.counts;
    expect(await counts()).toMatchObject({
      contacted: 1,
      replied: 1,
      meetings: 0,
      converted: 1,
    });

    // A converted lead closes only when the conversion was a mistake.
    expect(await move(leadId, "closed", 5)).toEqual(refused("not_allowed"));
    expect((await lead(leadId)).targets).toEqual([]);
    expect(await correct(leadId, conversion, null)).toEqual(ok);
    expect(await lead(leadId)).toMatchObject({
      stage: "converted",
      targets: ["closed"],
    });
    expect(await counts()).toMatchObject({ contacted: 1, converted: 0 });
    expect(await correct(leadId, message, null)).toEqual(ok);
    expect(await counts()).toMatchObject({ contacted: 0, replied: 0 });
    expect(await move(leadId, "closed", 5)).toEqual(ok);
  });

  it("never lift do-not-contact, and set it for an opt-out", async () => {
    const { leadId, draftId } = await prepared();
    await approve(leadId, draftId);
    const [first, second] = [randomUUID(), randomUUID()];
    await record(leadId, "reply", { id: first });
    const marked = async () => (await lead(leadId)).contact!.doNotContact;
    expect(await correct(leadId, first, happened("opt_out"))).toEqual(ok);
    expect(await marked()).toMatchObject({ marked: true, seq: 1 });
    expect(await correct(leadId, first, happened("reply"), 1)).toEqual(ok);
    await record(leadId, "opt_out", { id: second });
    expect(await correct(leadId, second, null)).toEqual(ok);
    expect(await marked()).toMatchObject({ marked: true, seq: 1 });
    expect(await sent(leadId, draftId)).toEqual(refused("do_not_contact"));
  });

  it("do not mark another contact than the owner saw", async () => {
    const companyId = await newCompany();
    const leadId = await newLead(companyId, null);
    const id = randomUUID();
    await record(leadId, "reply", { id });
    const contactId = await newContact(companyId);
    await store.setContact(project, leadId, { contactId });
    const change = {
      interactionId: id,
      expectedSeq: 0,
      contactId: null,
      happened: happened("opt_out"),
      reason: "x",
    };
    expect(await store.correct(project, leadId, change)).toEqual(
      refused("stale"),
    );
  });
});

it("takes a lead who wrote first to converted without a sent message", async () => {
  const leadId = await newLead(await newCompany(), null);
  await move(leadId, "qualified", 0);
  await record(leadId, "reply");
  expect(await move(leadId, "replied", 1)).toEqual(refused("record_required"));
  expect(await record(leadId, "inquiry")).toEqual(ok);
  expect(await move(leadId, "replied", 1)).toEqual(ok);
  await record(leadId, "conversion", { occurredOn: "2026-01-09" });
  expect(await move(leadId, "converted", 2)).toEqual(ok);
  expect((await store.overview(project)).subjects[0]!.counts).toMatchObject({
    leads: 1,
    contacted: 0,
    converted: 0,
    inbound: 1,
    inboundConverted: 1,
  });
});

it("takes a reopened lead further on a late reply to the earlier message", async () => {
  const today = new Date().toLocaleDateString("sv-SE");
  const { leadId, draftId } = await prepared();
  await approve(leadId, draftId);
  await sent(leadId, draftId);
  await move(leadId, "closed", 0);
  await move(leadId, "qualified", 1);
  expect(await move(leadId, "replied", 2)).toEqual(refused("record_required"));
  await record(leadId, "reply", { occurredOn: today });
  expect(await move(leadId, "replied", 2)).toEqual(ok);
});

it("does not advance a reopened lead on what happened before", async () => {
  const today = new Date().toLocaleDateString("sv-SE");
  const { leadId, draftId } = await prepared();
  await approve(leadId, draftId);
  await sent(leadId, draftId);
  await record(leadId, "inquiry");
  await record(leadId, "reply");
  await move(leadId, "closed", 0);
  await move(leadId, "qualified", 1);
  const required = refused("record_required");
  // The approved text was sent before, so a new one is needed.
  expect(await move(leadId, "draft_ready", 2)).toEqual(
    refused("approval_required"),
  );
  expect(await move(leadId, "replied", 2)).toEqual(required);
  // Recorded now, but of a day before it was reopened.
  await record(leadId, "inquiry", { occurredOn: "2026-01-20" });
  expect(await move(leadId, "replied", 2)).toEqual(required);

  const next = await newDraft(leadId);
  await approve(leadId, next);
  expect(await move(leadId, "draft_ready", 2)).toEqual(ok);
  expect(await move(leadId, "contacted", 3)).toEqual(required);
  await record(leadId, "sent", {
    draftId: next,
    draftVersion: 1,
    occurredOn: today,
  });
  expect(await move(leadId, "contacted", 3)).toEqual(ok);
  expect(await move(leadId, "replied", 4)).toEqual(required);
  await record(leadId, "reply", { occurredOn: today });
  expect(await move(leadId, "replied", 4)).toEqual(ok);
});

it("refuses an interaction or decision dated in the future", async () => {
  const { leadId } = await prepared();
  expect(await record(leadId, "reply", { occurredOn: "2999-01-01" })).toEqual(
    refused("future_date"),
  );
  // Nor a decision on contact.
  expect(
    await store.mark(project, {
      id: randomUUID(),
      companyId: await newCompany({ domain: "example.org" }),
      contactId: null,
      decision: "marked",
      expectedSeq: 0,
      decidedOn: "2999-01-01",
      reason: "They asked for it.",
    }),
  ).toEqual(refused("future_date"));
});

it("counts leads per opportunity from the recorded interactions", async () => {
  const { leadId, draftId } = await prepared();
  await newLead(await newCompany({ domain: "example.org" }), null);
  const unused = await storedOpportunity(pool, project);
  await approve(leadId, draftId);
  await sent(leadId, draftId);
  await record(leadId, "reply", { occurredOn: "2026-01-09" });
  const { subjects } = await store.overview(project);
  expect(subjects).toMatchObject([
    {
      id: opportunityId,
      counts: {
        leads: 2,
        contacted: 1,
        replied: 1,
        positive: 0,
        from: "2026-01-05",
        to: "2026-01-09",
      },
    },
    { id: unused, counts: { leads: 0, contacted: 0, from: null } },
  ]);
});

it("answers not found for another project's records", async () => {
  const { leadId, draftId, companyId, contactId } = await prepared();
  const interactionId = randomUUID();
  await record(leadId, "reply", { id: interactionId });
  const correction = {
    interactionId,
    expectedSeq: 0,
    contactId,
    happened: null,
    reason: "x",
  };
  expect(await store.getLead(other, leadId)).toBeNull();
  const elsewhere = await storedOpportunity(pool, other);
  const theirs = await newCompany({ domain: "example.net" }, other);
  const link = {
    id: randomUUID(),
    companyId: theirs,
    contactId: null,
    opportunityId: elsewhere,
    fields: leadFields,
  };
  const attempts = [
    store.editCompany(other, {
      id: companyId,
      expectedRevision: 1,
      fields: companyFields,
    }),
    store.addContact(other, {
      id: randomUUID(),
      companyId,
      otherThan: [],
      fields: contactFields,
    }),
    store.editContact(other, {
      id: contactId,
      expectedRevision: 1,
      fields: contactFields,
    }),
    mark({ companyId }, "marked", 0, other),
    mark({ contactId }, "marked", 0, other),
    store.addLead(other, { ...link, companyId }),
    store.addLead(other, { ...link, contactId }),
    store.addLead(other, { ...link, opportunityId }),
    store.editLead(other, leadId, { expectedRevision: 1, fields: leadFields }),
    store.setContact(other, leadId, { contactId }),
    store.moveLead(other, leadId, {
      to: "closed",
      expectedMove: 0,
      note: "",
    }),
    store.addDraft(other, leadId, {
      id: randomUUID(),
      leadRevision: 1,
      fields: text,
    }),
    store.editDraft(other, leadId, {
      id: draftId,
      expectedVersion: 1,
      leadRevision: 1,
      fields: text,
    }),
    store.approve(other, leadId, {
      draftId,
      version: 1,
      channel: "email",
      recipient: "ada@example.com",
    }),
    store.correct(other, leadId, correction),
    store.record(other, leadId, {
      id: randomUUID(),
      type: "reply",
      occurredOn: "2026-01-05",
      note: "",
      draftId: null,
      draftVersion: null,
      contactId: null,
    }),
  ];
  for (const [index, result] of (await Promise.all(attempts)).entries()) {
    expect(result, String(index)).toEqual(refused("not_found"));
  }
  const seen = JSON.stringify(await store.overview(other));
  for (const id of [leadId, companyId, contactId, opportunityId]) {
    expect(seen).not.toContain(id);
  }
  // A draft of one lead is not reached through another.
  const second = await newLead(companyId, contactId);
  expect(await approve(second, draftId)).toEqual(refused("not_found"));
  expect(await sent(second, draftId)).toEqual(refused("not_found"));
  expect(await store.correct(project, second, correction)).toEqual(
    refused("not_found"),
  );
});

it("refuses to rewrite, move or delete records in the database", async () => {
  const { leadId, draftId, contactId } = await prepared();
  expect(await approve(leadId, draftId)).toEqual(ok);
  expect(await sent(leadId, draftId)).toEqual(ok);
  const [message] = (await lead(leadId)).interactions;
  expect(await correct(leadId, message!.id, null)).toEqual(ok);
  expect(await move(leadId, "closed", 0)).toEqual(ok);
  expect(await mark({ contactId })).toEqual(ok);
  const changes = {
    growth_companies: `project_id = '${other}'`,
    growth_contacts: `company_id = '${randomUUID()}'`,
    growth_leads: `opportunity_id = '${randomUUID()}'`,
    growth_drafts: `lead_id = '${randomUUID()}'`,
    growth_marks: "reason = 'x'",
    growth_lead_revisions: "fields = '{}'",
    growth_lead_moves: "note = 'x'",
    growth_draft_versions: "body = 'x'",
    growth_approvals: "recipient = 'x'",
    growth_interactions: "note = 'x'",
    growth_corrections: "reason = 'x'",
  };
  for (const [table, change] of Object.entries(changes)) {
    // A row trigger proves nothing on an empty table.
    const { rowCount } = await pool.query(`SELECT 1 FROM ${table} LIMIT 1`);
    expect(rowCount, table).toBe(1);
    for (const statement of [
      `UPDATE ${table} SET ${change}`,
      `DELETE FROM ${table}`,
      `TRUNCATE ${table} CASCADE`,
    ]) {
      await expect(pool.query(statement), statement).rejects.toMatchObject(
        KEPT,
      );
    }
  }
});
