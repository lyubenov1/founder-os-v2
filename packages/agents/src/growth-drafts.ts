import { schema, type Database } from "@founderos/database/connection";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  approveSchema,
  draftAddSchema,
  draftEditSchema,
  interactionSchema,
  type LeadFields,
} from "./growth-inputs.js";
import { changeLead, type Lead } from "./growth-lead-shared.js";
import {
  lockAndCheckMarks,
  markOptOut,
  type Reader,
  today,
} from "./growth-marks.js";
import { isFinished, recipientOf, type LeadStage } from "./growth-rules.js";
import { rejected, type Tx } from "./opportunity-shared.js";
import { holds } from "./venture-shared.js";

/*
 * Outreach drafts, their approval, and what the owner records by hand. The app
 * sends nothing. An approval counts only for the current version of its draft
 * and only while the recipient on record is the one approved.
 */

const {
  growthCompanies: companies,
  growthContacts: contacts,
  growthLeadRevisions: revisions,
  growthDrafts: drafts,
  growthDraftVersions: versions,
  growthApprovals: approvals,
  growthInteractions: interactions,
} = schema;

/** The lead's drafts with all versions, oldest first, and who each reaches. */
export async function draftsOf(source: Reader, lead: Lead) {
  const [company] = await source
    .select()
    .from(companies)
    .where(eq(companies.id, lead.companyId));
  const [contact] = lead.contactId
    ? await source
        .select()
        .from(contacts)
        .where(eq(contacts.id, lead.contactId))
    : [];
  const draftRows = await source
    .select()
    .from(drafts)
    .where(eq(drafts.leadId, lead.id))
    .orderBy(asc(drafts.createdAt), asc(drafts.id));
  const versionRows = await source
    .select({ version: versions, approval: approvals })
    .from(versions)
    .leftJoin(
      approvals,
      and(
        eq(approvals.draftId, versions.draftId),
        eq(approvals.version, versions.version),
      ),
    )
    .where(
      inArray(
        versions.draftId,
        draftRows.map((draft) => draft.id),
      ),
    )
    .orderBy(asc(versions.version));
  return draftRows.map((draft) => {
    const own = versionRows.filter((row) => row.version.draftId === draft.id);
    const current = own.at(-1)!;
    const { channel } = current.version;
    const recipient = recipientOf(channel, company!, contact ?? null);
    return {
      id: draft.id,
      version: draft.version,
      channel,
      subject: current.version.subject,
      body: current.version.body,
      leadRevision: current.version.leadRevision,
      /** Null when the records have no address for the channel. */
      recipient,
      approved:
        current.approval !== null && current.approval.recipient === recipient,
      versions: own.map(({ version, approval }) => ({
        version: version.version,
        channel: version.channel,
        subject: version.subject,
        body: version.body,
        leadRevision: version.leadRevision,
        createdAt: version.createdAt.toISOString(),
        approval: approval && {
          recipient: approval.recipient,
          createdAt: approval.createdAt.toISOString(),
        },
      })),
    };
  });
}

/** Refuses a draft for a lead that changed or has no observed signal. */
async function signalProblem(tx: Tx, lead: Lead, leadRevision: number) {
  if (lead.revision !== leadRevision) return rejected("stale");
  const [row] = await tx
    .select({ fields: revisions.fields })
    .from(revisions)
    .where(and(eq(revisions.leadId, lead.id), eq(revisions.seq, leadRevision)));
  return (row!.fields as LeadFields).buyingSignal
    ? null
    : rejected("signal_required");
}

/** Why nothing outgoing is allowed on the lead. Holds the marks as they are. */
async function outgoingProblem(tx: Tx, lead: Lead) {
  if (await lockAndCheckMarks(tx, lead.companyId, lead.contactId)) {
    return rejected("do_not_contact");
  }
  return isFinished(lead.stage as LeadStage) ? rejected("not_allowed") : null;
}

export function createDraftStore(db: Database) {
  return {
    async addDraft(projectId: string, leadId: string, input: unknown) {
      const parsed = draftAddSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { id, leadRevision, fields } = parsed.data;
      return changeLead(db, projectId, leadId, async (tx, lead) => {
        const [kept] = await tx.select().from(drafts).where(eq(drafts.id, id));
        if (kept) {
          if (kept.leadId !== lead.id) return rejected("conflict");
          const [first] = await tx
            .select()
            .from(versions)
            .where(and(eq(versions.draftId, id), eq(versions.version, 1)));
          return holds(first!, fields)
            ? { status: "ok" as const, id }
            : rejected("already_added");
        }
        const problem = await signalProblem(tx, lead, leadRevision);
        if (problem) return problem;
        await tx.insert(drafts).values({ id, leadId: lead.id });
        await tx.insert(versions).values({
          ...fields,
          draftId: id,
          version: 1,
          leadId: lead.id,
          leadRevision,
        });
        return { status: "ok" as const, id };
      });
    },

    /** Adds a version, which no approval covers yet. */
    async editDraft(projectId: string, leadId: string, input: unknown) {
      const parsed = draftEditSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { id, expectedVersion, leadRevision, fields } = parsed.data;
      return changeLead(db, projectId, leadId, async (tx, lead) => {
        const own = and(eq(drafts.id, id), eq(drafts.leadId, lead.id));
        const [draft] = await tx.select().from(drafts).where(own);
        if (!draft) return rejected("not_found");
        if (draft.version !== expectedVersion) return rejected("stale");
        const problem = await signalProblem(tx, lead, leadRevision);
        if (problem) return problem;
        const version = draft.version + 1;
        await tx.insert(versions).values({
          ...fields,
          draftId: id,
          version,
          leadId: lead.id,
          leadRevision,
        });
        await tx.update(drafts).set({ version }).where(own);
        return { status: "ok" as const };
      });
    },

    async approve(projectId: string, leadId: string, input: unknown) {
      const parsed = approveSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const sent = parsed.data;
      return changeLead(db, projectId, leadId, async (tx, lead) => {
        const problem = await outgoingProblem(tx, lead);
        if (problem) return problem;
        const draft = (await draftsOf(tx, lead)).find(
          (item) => item.id === sent.draftId,
        );
        if (!draft) return rejected("not_found");
        if (draft.recipient === null) return rejected("recipient_missing");
        if (
          draft.version !== sent.version ||
          draft.channel !== sent.channel ||
          draft.recipient !== sent.recipient
        ) {
          return rejected("stale");
        }
        if (draft.approved) return { status: "ok" as const };
        // Approved for another recipient: only a new version can be approved.
        if (draft.versions.at(-1)!.approval) return rejected("not_allowed");
        await tx.insert(approvals).values(sent);
        return { status: "ok" as const };
      });
    },

    /** Records what happened. An opt-out also marks do-not-contact. */
    async record(projectId: string, leadId: string, input: unknown) {
      const parsed = interactionSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      // It cannot be corrected later, and counts go by the day.
      const { contactId: seen, ...fields } = parsed.data;
      if (fields.occurredOn > today()) return rejected("future_date");
      return changeLead(db, projectId, leadId, async (tx, lead) => {
        const sent = { ...fields, leadId: lead.id };
        const [kept] = await tx
          .select()
          .from(interactions)
          .where(eq(interactions.id, sent.id));
        if (kept) {
          return holds(kept, sent)
            ? { status: "ok" as const }
            : rejected("conflict");
        }
        if (lead.contactId !== seen) return rejected("stale");
        if (sent.type === "sent") {
          const problem = await outgoingProblem(tx, lead);
          if (problem) return problem;
          const draft = (await draftsOf(tx, lead)).find(
            (item) => item.id === sent.draftId,
          );
          if (!draft) return rejected("not_found");
          if (draft.version !== sent.draftVersion) return rejected("stale");
          if (!draft.approved) return rejected("approval_required");
          const [before] = await tx
            .select({ id: interactions.id })
            .from(interactions)
            .where(
              and(
                eq(interactions.draftId, draft.id),
                eq(interactions.draftVersion, draft.version),
              ),
            );
          if (before) return rejected("already_sent");
        }
        await tx.insert(interactions).values(sent);
        if (sent.type === "opt_out") {
          const { companyId, contactId } = lead;
          await markOptOut(
            tx,
            projectId,
            contactId
              ? { companyId: null, contactId }
              : { companyId, contactId: null },
            sent.occurredOn,
          );
        }
        return { status: "ok" as const };
      });
    },
  };
}
