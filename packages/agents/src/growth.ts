import { schema, type Database } from "@founderos/database/connection";
import { and, asc, eq, sql } from "drizzle-orm";
import { createDraftStore, draftsOf } from "./growth-drafts.js";
import {
  leadAddSchema,
  leadContactSchema,
  leadEditSchema,
  leadMoveSchema,
  type LeadFields,
} from "./growth-inputs.js";
import {
  createCorrectionStore,
  hasStanding,
  interactionsOf,
  sinceReopened,
  standing,
} from "./growth-interactions.js";
import { changeLead, type Lead } from "./growth-lead-shared.js";
import {
  createMarkStore,
  doNotContact,
  lockAndCheckMarks,
  marksOf,
} from "./growth-marks.js";
import { createGrowthRecordStore } from "./growth-records.js";
import {
  countLeads,
  LEAD_TARGETS,
  sameName,
  type InteractionType,
  type LeadStage,
} from "./growth-rules.js";
import { modelOrigins } from "./opportunity-links.js";
import { rejected, type Source, type Tx } from "./opportunity-shared.js";
import { isUuid } from "./project-scope.js";
import { holds } from "./venture-shared.js";

/*
 * Leads and outreach. Every read and write names a project, and a record of
 * another project is not found. A change of a lead locks its row, so checks
 * and changes happen on the same state.
 */

const {
  growthCompanies: companies,
  growthContacts: contacts,
  growthLeads: leads,
  growthLeadRevisions: revisions,
  growthLeadMoves: moves,
  opportunities,
  opportunityRevisions,
  ventures,
  ventureRevisions,
} = schema;

type Mark = Awaited<ReturnType<typeof marksOf>>[number];

const toCompany = (row: typeof companies.$inferSelect, marks: Mark[]) => ({
  id: row.id,
  revision: row.revision,
  name: row.name,
  domain: row.domain,
  profile: row.profile,
  source: row.source,
  doNotContact: doNotContact(marks, row.id),
});

const toContact = (row: typeof contacts.$inferSelect, marks: Mark[]) => ({
  id: row.id,
  companyId: row.companyId,
  revision: row.revision,
  name: row.name,
  role: row.role,
  email: row.email,
  profile: row.profile,
  source: row.source,
  doNotContact: doNotContact(marks, row.id),
});

/** The project's opportunities, each named as the venture it became, if any. */
async function subjectsOf(source: Source, projectId: string) {
  const rows = await source
    .select({
      id: opportunities.id,
      stage: opportunities.stage,
      ventureId: ventures.id,
      name: sql<string>`coalesce(${ventureRevisions.fields} ->> 'name', ${opportunityRevisions.fields} ->> 'name')`,
    })
    .from(opportunities)
    .innerJoin(
      opportunityRevisions,
      and(
        eq(opportunityRevisions.opportunityId, opportunities.id),
        eq(opportunityRevisions.seq, opportunities.revision),
      ),
    )
    .leftJoin(ventures, eq(ventures.opportunityId, opportunities.id))
    .leftJoin(
      ventureRevisions,
      and(
        eq(ventureRevisions.ventureId, ventures.id),
        eq(ventureRevisions.seq, ventures.revision),
      ),
    )
    .where(eq(opportunities.projectId, projectId))
    .orderBy(asc(opportunities.createdAt), asc(opportunities.id));
  const origins = await modelOrigins(
    source,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    ...row,
    /** Set if the name may contain a model's words. */
    modelOrigin: origins.get(row.id) ?? null,
  }));
}

const takesLeads = (stage: string) =>
  stage === "validated" || stage === "venture";

/** What the records must show before a lead can hold a stage, or null. */
async function moveProblem(tx: Tx, lead: Lead, to: LeadStage) {
  const from = lead.stage as LeadStage;
  const { current, earlier } = await sinceReopened(tx, lead);
  if (to === "draft_ready") {
    if (await lockAndCheckMarks(tx, lead.companyId, lead.contactId)) {
      return rejected("do_not_contact");
    }
    // One that was used before the lead was reopened cannot be sent again.
    const approved = (await draftsOf(tx, lead)).some(
      (draft) =>
        draft.approved &&
        !earlier.some(
          (item) =>
            item.draftId === draft.id && item.draftVersion === draft.version,
        ),
    );
    return approved ? null : rejected("approval_required");
  }
  if (from === "converted") {
    return hasStanding([...earlier, ...current], "conversion")
      ? rejected("not_allowed")
      : null;
  }
  const needed: Partial<Record<LeadStage, InteractionType[]>> = {
    contacted: ["sent"],
    // Without a message of the owner there is nothing to reply to.
    replied:
      from === "qualified" && !hasStanding([...earlier, ...current], "sent")
        ? ["inquiry"]
        : from === "qualified"
          ? ["inquiry", "reply", "positive_reply"]
          : ["reply", "positive_reply"],
    converted: ["conversion"],
  };
  const types = needed[to];
  return !types || hasStanding(current, ...types)
    ? null
    : rejected("record_required");
}

/** Adds to each contact whether another of its name there is marked. */
const withNamesakes = (people: ReturnType<typeof toContact>[]) =>
  people.map((person) => ({
    ...person,
    markedNamesake: people.some(
      (other) =>
        other.id !== person.id &&
        other.companyId === person.companyId &&
        other.doNotContact.marked &&
        sameName(other.name, person.name),
    ),
  }));

const snapshot = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

export function createGrowthStore(db: Database) {
  return {
    ...createGrowthRecordStore(db),
    ...createMarkStore(db),
    ...createDraftStore(db),
    ...createCorrectionStore(db),

    /** Everything the project's list page shows, read from one snapshot. */
    async overview(projectId: string) {
      if (!isUuid(projectId)) {
        return { companies: [], contacts: [], leads: [], subjects: [] };
      }
      return db.transaction(async (tx) => {
        const companyRows = await tx
          .select()
          .from(companies)
          .where(eq(companies.projectId, projectId))
          .orderBy(sql`lower(${companies.name})`, asc(companies.id));
        const contactRows = await tx
          .select()
          .from(contacts)
          .where(eq(contacts.projectId, projectId))
          .orderBy(sql`lower(${contacts.name})`, asc(contacts.id));
        const marks = await marksOf(
          tx,
          companyRows.map((row) => row.id),
          contactRows.map((row) => row.id),
        );
        const leadRows = await tx
          .select()
          .from(leads)
          .where(eq(leads.projectId, projectId))
          .orderBy(asc(leads.createdAt), asc(leads.id));
        const happened = await interactionsOf(
          tx,
          leadRows.map((row) => row.id),
        );
        const subjects = (await subjectsOf(tx, projectId)).flatMap(
          ({ stage, ...subject }) => {
            const own = leadRows.filter(
              (lead) => lead.opportunityId === subject.id,
            );
            if (!takesLeads(stage) && own.length === 0) return [];
            return {
              ...subject,
              takesLeads: takesLeads(stage),
              counts: countLeads(
                own.map((lead) =>
                  standing(happened.filter((item) => item.leadId === lead.id)),
                ),
              ),
            };
          },
        );
        return {
          companies: companyRows.map((row) => toCompany(row, marks)),
          contacts: withNamesakes(
            contactRows.map((row) => toContact(row, marks)),
          ),
          leads: leadRows.map((row) => ({
            id: row.id,
            companyId: row.companyId,
            contactId: row.contactId,
            opportunityId: row.opportunityId,
            stage: row.stage as LeadStage,
            updatedAt: row.updatedAt.toISOString(),
          })),
          subjects,
        };
      }, snapshot);
    },

    /** Everything about one lead, read from one snapshot. */
    async getLead(projectId: string, id: string) {
      if (!isUuid(projectId) || !isUuid(id)) return null;
      return db.transaction(async (tx) => {
        const [lead] = await tx
          .select()
          .from(leads)
          .where(and(eq(leads.id, id), eq(leads.projectId, projectId)));
        if (!lead) return null;
        const [company] = await tx
          .select()
          .from(companies)
          .where(eq(companies.id, lead.companyId));
        const contactRows = await tx
          .select()
          .from(contacts)
          .where(eq(contacts.companyId, lead.companyId))
          .orderBy(sql`lower(${contacts.name})`, asc(contacts.id));
        const contactIds = contactRows.map((row) => row.id);
        const marks = await marksOf(tx, [lead.companyId], contactIds);
        const people = withNamesakes(
          contactRows.map((row) => toContact(row, marks)),
        );
        const subject = (await subjectsOf(tx, projectId)).find(
          (item) => item.id === lead.opportunityId,
        )!;
        const revisionRows = await tx
          .select()
          .from(revisions)
          .where(eq(revisions.leadId, id))
          .orderBy(asc(revisions.seq));
        const moveRows = await tx
          .select()
          .from(moves)
          .where(eq(moves.leadId, id))
          .orderBy(asc(moves.seq));
        const happened = await interactionsOf(tx, [id]);
        const stage = lead.stage as LeadStage;
        return {
          id: lead.id,
          revision: lead.revision,
          fields: revisionRows.at(-1)!.fields as LeadFields,
          stage,
          moveSeq: lead.moveSeq,
          targets:
            stage === "converted" && hasStanding(happened, "conversion")
              ? []
              : LEAD_TARGETS[stage],
          createdAt: lead.createdAt.toISOString(),
          company: toCompany(company!, marks),
          contact: people.find((item) => item.id === lead.contactId) ?? null,
          /** Who could be named as the contact while there is none. */
          contacts: lead.contactId ? [] : people,
          subject: {
            id: subject.id,
            name: subject.name,
            ventureId: subject.ventureId,
            modelOrigin: subject.modelOrigin,
          },
          revisions: revisionRows.map((row) => ({
            seq: row.seq,
            fields: row.fields as LeadFields,
            createdAt: row.createdAt.toISOString(),
          })),
          moves: moveRows.map((row) => ({
            seq: row.seq,
            from: row.fromStage as LeadStage,
            to: row.toStage as LeadStage,
            note: row.note,
            createdAt: row.createdAt.toISOString(),
          })),
          drafts: await draftsOf(tx, lead),
          interactions: happened.map((item) => ({
            ...item,
            createdAt: item.createdAt.toISOString(),
            corrections: item.corrections.map((correction) => ({
              ...correction,
              createdAt: correction.createdAt.toISOString(),
            })),
          })),
        };
      }, snapshot);
    },

    async addLead(projectId: string, input: unknown) {
      const parsed = leadAddSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      if (!isUuid(projectId)) return rejected("not_found");
      const { fields, ...link } = parsed.data;
      const { id, companyId, contactId, opportunityId } = link;
      return db.transaction(async (tx) => {
        const [company] = await tx
          .select({ id: companies.id })
          .from(companies)
          .where(
            and(
              eq(companies.id, companyId),
              eq(companies.projectId, projectId),
            ),
          );
        const [contact] = contactId
          ? await tx
              .select({ id: contacts.id })
              .from(contacts)
              .where(
                and(
                  eq(contacts.id, contactId),
                  eq(contacts.companyId, companyId),
                ),
              )
          : [];
        // Held, so that it cannot leave its stage at this moment.
        const [opportunity] = await tx
          .select({ stage: opportunities.stage })
          .from(opportunities)
          .where(
            and(
              eq(opportunities.id, opportunityId),
              eq(opportunities.projectId, projectId),
            ),
          )
          .for("share");
        if (!company || (contactId && !contact) || !opportunity) {
          return rejected("not_found");
        }
        const [kept] = await tx.select().from(leads).where(eq(leads.id, id));
        if (!kept && !takesLeads(opportunity.stage)) {
          return rejected("not_allowed");
        }
        const [added] = kept
          ? []
          : await tx
              .insert(leads)
              .values({ ...link, projectId })
              .onConflictDoNothing()
              .returning({ id: leads.id });
        if (added) {
          await tx.insert(revisions).values({ leadId: id, seq: 1, fields });
          return { status: "ok" as const, id };
        }
        // A repeated request creates nothing new.
        const [first] = await tx
          .select({ lead: leads, fields: revisions.fields })
          .from(leads)
          .innerJoin(
            revisions,
            and(eq(revisions.leadId, leads.id), eq(revisions.seq, 1)),
          )
          .where(and(eq(leads.id, id), eq(leads.projectId, projectId)));
        return first &&
          holds(first.lead, link) &&
          holds(first.fields as LeadFields, fields)
          ? { status: "ok" as const, id }
          : rejected("conflict");
      });
    },

    async editLead(projectId: string, leadId: string, input: unknown) {
      const parsed = leadEditSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { expectedRevision, fields } = parsed.data;
      return changeLead(db, projectId, leadId, async (tx, lead) => {
        if (lead.revision !== expectedRevision) return rejected("stale");
        const seq = lead.revision + 1;
        await tx.insert(revisions).values({ leadId: lead.id, seq, fields });
        await tx
          .update(leads)
          .set({ revision: seq })
          .where(eq(leads.id, lead.id));
        return { status: "ok" as const };
      });
    },

    /** Names the contact of a lead that has none. It then stays. */
    async setContact(projectId: string, leadId: string, input: unknown) {
      const parsed = leadContactSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { contactId } = parsed.data;
      return changeLead(db, projectId, leadId, async (tx, lead) => {
        if (lead.contactId === contactId) return { status: "ok" as const };
        if (lead.contactId) return rejected("not_allowed");
        const [contact] = await tx
          .select({ id: contacts.id })
          .from(contacts)
          .where(
            and(
              eq(contacts.id, contactId),
              eq(contacts.companyId, lead.companyId),
            ),
          );
        if (!contact) return rejected("not_found");
        await tx.update(leads).set({ contactId }).where(eq(leads.id, lead.id));
        return { status: "ok" as const };
      });
    },

    async moveLead(projectId: string, leadId: string, input: unknown) {
      const parsed = leadMoveSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { to, expectedMove, note } = parsed.data;
      return changeLead(db, projectId, leadId, async (tx, lead) => {
        if (lead.moveSeq !== expectedMove) return rejected("stale");
        const from = lead.stage as LeadStage;
        if (!LEAD_TARGETS[from].includes(to)) return rejected("not_allowed");
        const problem = await moveProblem(tx, lead, to);
        if (problem) return problem;
        const seq = lead.moveSeq + 1;
        await tx.insert(moves).values({
          leadId: lead.id,
          seq,
          fromStage: from,
          toStage: to,
          note,
          createdAt: sql`clock_timestamp()`,
        });
        await tx
          .update(leads)
          .set({ stage: to, moveSeq: seq })
          .where(eq(leads.id, lead.id));
        return { status: "ok" as const };
      });
    },
  };
}

export type GrowthStore = ReturnType<typeof createGrowthStore>;
export type GrowthOverview = Awaited<ReturnType<GrowthStore["overview"]>>;
export type GrowthLead = NonNullable<
  Awaited<ReturnType<GrowthStore["getLead"]>>
>;
