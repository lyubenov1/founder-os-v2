import { randomUUID } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import { and, asc, eq, inArray, or } from "drizzle-orm";
import { markSchema } from "./growth-inputs.js";
import { rejected, type Tx } from "./opportunity-shared.js";
import { isUuid } from "./project-scope.js";
import { holds } from "./venture-shared.js";

/*
 * Do-not-contact. A decision changes the row of its company or contact, and an
 * approval or a sent message holds that row, so one always waits for the other
 * and then sees it.
 */

const {
  growthCompanies: companies,
  growthContacts: contacts,
  growthMarks: marks,
} = schema;

/** A connection or a transaction, to read from. */
export type Reader = Pick<Database, "select">;

type Mark = typeof marks.$inferSelect;
type Target = { companyId: string | null; contactId: string | null };

/** What is decided about one company or contact, oldest first. */
export function doNotContact(all: readonly Mark[], targetId: string) {
  const history = all
    .filter((mark) => (mark.companyId ?? mark.contactId) === targetId)
    .map(({ seq, action, reason, decidedOn }) => ({
      seq,
      action,
      reason,
      decidedOn,
    }));
  const last = history.at(-1);
  return { marked: last?.action === "marked", seq: last?.seq ?? 0, history };
}

export async function marksOf(
  source: Reader,
  companyIds: string[],
  contactIds: string[],
) {
  return source
    .select()
    .from(marks)
    .where(
      or(
        inArray(marks.companyId, companyIds),
        inArray(marks.contactId, contactIds),
      ),
    )
    .orderBy(asc(marks.seq));
}

/**
 * Whether the company or the contact is marked. Both stay as they are until
 * the transaction ends.
 */
export async function lockAndCheckMarks(
  tx: Tx,
  companyId: string,
  contactId: string | null,
) {
  await tx
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.id, companyId))
    .for("share");
  if (contactId) {
    await tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(eq(contacts.id, contactId))
      .for("share");
  }
  const found = await marksOf(tx, [companyId], contactId ? [contactId] : []);
  return [companyId, contactId].some(
    (id) => id !== null && doNotContact(found, id).marked,
  );
}

/** Locks the project's company or contact and reads what is decided on it. */
async function lockTarget(tx: Tx, projectId: string, target: Target) {
  const table = target.companyId ? companies : contacts;
  const id = (target.companyId ?? target.contactId)!;
  const [row] = await tx
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.id, id), eq(table.projectId, projectId)))
    .for("no key update");
  if (!row) return null;
  const found = await marksOf(
    tx,
    target.companyId ? [id] : [],
    target.companyId ? [] : [id],
  );
  return doNotContact(found, id);
}

/**
 * Marks the contact of a lead that opted out, or its company when it names no
 * contact. One that is marked already stays as it is.
 */
export async function markOptOut(
  tx: Tx,
  projectId: string,
  lead: Target,
  decidedOn: string,
) {
  const { contactId } = lead;
  const target = {
    companyId: contactId ? null : lead.companyId,
    contactId,
  };
  const current = (await lockTarget(tx, projectId, target))!;
  if (current.marked) return;
  await tx.insert(marks).values({
    ...target,
    id: randomUUID(),
    seq: current.seq + 1,
    action: "marked",
    reason: "Opted out, recorded on a lead.",
    decidedOn,
  });
}

/** The day on this machine, which is the owner's. */
export const dayOf = (at = new Date()) => at.toLocaleDateString("sv-SE");

export function createMarkStore(db: Database) {
  return {
    /** Marks do-not-contact or lifts it. Every decision is kept. */
    async mark(projectId: string, input: unknown) {
      const parsed = markSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      if (!isUuid(projectId)) return rejected("not_found");
      const { expectedSeq, decision, ...rest } = parsed.data;
      if (rest.decidedOn > dayOf()) return rejected("future_date");
      const sent = { ...rest, action: decision };
      return db.transaction(async (tx) => {
        const current = await lockTarget(tx, projectId, sent);
        if (!current) return rejected("not_found");
        const [kept] = await tx
          .select()
          .from(marks)
          .where(eq(marks.id, sent.id));
        if (kept) {
          return holds(kept, sent)
            ? { status: "ok" as const }
            : rejected("conflict");
        }
        if (current.seq !== expectedSeq) return rejected("stale");
        if (current.marked === (sent.action === "marked")) {
          return rejected("not_allowed");
        }
        await tx.insert(marks).values({ ...sent, seq: current.seq + 1 });
        return { status: "ok" as const };
      });
    },
  };
}
