import { schema, type Database } from "@founderos/database/connection";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { correctionSchema } from "./growth-inputs.js";
import { changeLead, type Lead } from "./growth-lead-shared.js";
import { dayOf, markOptOut, type Reader } from "./growth-marks.js";
import type { InteractionType } from "./growth-rules.js";
import { rejected } from "./opportunity-shared.js";

/*
 * What happened with a lead. A correction is added beside what was recorded
 * and never replaces it; the last one holds.
 */

const {
  growthCorrections: corrections,
  growthInteractions: interactions,
  growthLeadMoves: moves,
} = schema;

/** The interactions of the leads with their corrections, by day. */
export async function interactionsOf(source: Reader, leadIds: string[]) {
  const rows = await source
    .select()
    .from(interactions)
    .where(inArray(interactions.leadId, leadIds))
    .orderBy(asc(interactions.createdAt), asc(interactions.id));
  const corrected = await source
    .select()
    .from(corrections)
    .where(
      inArray(
        corrections.interactionId,
        rows.map((row) => row.id),
      ),
    )
    .orderBy(asc(corrections.seq));
  return rows
    .map((row) => {
      const own = corrected.filter((item) => item.interactionId === row.id);
      const { type, occurredOn, note } = own.at(-1) ?? row;
      return {
        id: row.id,
        leadId: row.leadId,
        draftId: row.draftId,
        draftVersion: row.draftVersion,
        createdAt: row.createdAt,
        /** What holds now. Without a type and a day it did not happen. */
        type,
        occurredOn,
        note,
        recorded: {
          type: row.type,
          occurredOn: row.occurredOn,
          note: row.note,
        },
        corrections: own.map((item) => ({
          seq: item.seq,
          type: item.type,
          occurredOn: item.occurredOn,
          note: item.note,
          reason: item.reason,
          createdAt: item.createdAt,
        })),
      };
    })
    .sort((a, b) => {
      const [x, y] = [a, b].map(
        (item) => item.occurredOn ?? item.recorded.occurredOn,
      );
      return x! < y! ? -1 : x! > y! ? 1 : 0;
    });
}
type Interaction = Awaited<ReturnType<typeof interactionsOf>>[number];

/** What did happen, after corrections. */
export const standing = (all: readonly Interaction[]) =>
  all.flatMap(({ type, occurredOn }) =>
    type && occurredOn ? [{ type, occurredOn }] : [],
  );

/**
 * The lead's interactions in two parts: those a stage can rest on, and those
 * of the time before the lead was last reopened.
 */
export async function sinceReopened(source: Reader, lead: Lead) {
  const all = await interactionsOf(source, [lead.id]);
  const [reopened] = await source
    .select({ at: moves.createdAt })
    .from(moves)
    .where(and(eq(moves.leadId, lead.id), eq(moves.fromStage, "closed")))
    .orderBy(desc(moves.seq))
    .limit(1);
  const isNew = (item: Interaction) =>
    !reopened ||
    (item.createdAt > reopened.at &&
      (item.occurredOn ?? "") >= dayOf(reopened.at));
  return {
    current: all.filter(isNew),
    earlier: all.filter((item) => !isNew(item)),
  };
}

export const hasStanding = (
  all: readonly Interaction[],
  ...types: InteractionType[]
) => standing(all).some((item) => types.includes(item.type));

export function createCorrectionStore(db: Database) {
  return {
    /**
     * Corrects what was recorded, or says that it did not happen, which is
     * final. Do-not-contact is only ever set by this, never lifted.
     */
    async correct(projectId: string, leadId: string, input: unknown) {
      const parsed = correctionSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { interactionId, expectedSeq, contactId, happened, reason } =
        parsed.data;
      if (happened && happened.occurredOn > dayOf()) {
        return rejected("future_date");
      }
      return changeLead(db, projectId, leadId, async (tx, lead) => {
        const item = (await interactionsOf(tx, [lead.id])).find(
          ({ id }) => id === interactionId,
        );
        if (!item) return rejected("not_found");
        if (
          item.corrections.length !== expectedSeq ||
          lead.contactId !== contactId
        ) {
          return rejected("stale");
        }
        // A sent message stays tied to its draft, and nothing else becomes one.
        if (
          item.type === null ||
          (happened && (happened.type === "sent") !== (item.type === "sent"))
        ) {
          return rejected("not_allowed");
        }
        await tx.insert(corrections).values({
          interactionId,
          seq: expectedSeq + 1,
          type: happened?.type ?? null,
          occurredOn: happened?.occurredOn ?? null,
          note: happened?.note ?? "",
          reason,
        });
        if (happened?.type === "opt_out" && item.type !== "opt_out") {
          await markOptOut(tx, projectId, lead, happened.occurredOn);
        }
        return { status: "ok" as const };
      });
    },
  };
}
