import { schema, type Database } from "@founderos/database/connection";
import { and, eq } from "drizzle-orm";
import { textHash } from "./knowledge-change.js";
import { createOpportunityStore } from "./opportunities.js";
import { markdownBlock, markdownInline } from "./signal-export.js";
import { createSignalStore } from "./signals.js";

/*
 * The text proposed from a saved insight, a stage decision, a completed
 * experiment or a corrected claim. Everything recorded is escaped or fenced,
 * so none of it becomes markup, front matter or a link. The same record gives
 * the same text, so its hash tells whether the source has changed.
 */

const {
  signals,
  signalClaims,
  signalInsights,
  opportunities,
  opportunityExperiments: experiments,
} = schema;

export const RECORD_KINDS = [
  "insight",
  "decision",
  "experiment",
  "claim",
] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

/** Whether a record of the kind is named with a number too. */
export const isNumbered = (kind: string) =>
  kind === "decision" || kind === "claim";

export type RecordRef = {
  record: RecordKind;
  /** The insight, experiment or claim, or the opportunity of a decision. */
  id: string;
  /** The number of a decision, or the version of a claim. */
  seq?: number | undefined;
};

export type RecordText = {
  text: string;
  label: string;
  /** From a captured signal, not verified. */
  outside: boolean;
  /** May contain a model's words the owner accepted. */
  model: boolean;
  /** The run it was accepted from, if one. */
  runId: string | null;
  sha256: string;
  /** The page of the record, without the project. */
  href: string;
};

const paragraphs = (blocks: (string | false)[]) =>
  `${blocks.filter(Boolean).join("\n\n")}\n`;

const field = (name: string, value: string) =>
  value ? `${name}:\n\n${markdownBlock(value)}` : false;

export function createRecordReader(db: Database, workspaceId: string) {
  async function insight(projectId: string, id: string) {
    const [row] = await db
      .select({ signalId: signals.id })
      .from(signalInsights)
      .innerJoin(signals, eq(signals.id, signalInsights.signalId))
      .where(and(eq(signalInsights.id, id), eq(signals.projectId, projectId)));
    if (!row) return null;
    const found = await createSignalStore(db).get(
      { workspaceId, projectId },
      row.signalId,
    );
    const item = found?.insights.find((entry) => entry.id === id);
    if (!found || !item) return null;
    const claims = item.claims.map(
      (claim) =>
        `- ${markdownInline(claim.statement)} (${claim.status === "supported" ? "supported" : `${claim.status}, not supported`})`,
    );
    return {
      label: `Insight from ${found.signal.title || "an untitled signal"}`,
      outside: item.outside,
      model: item.model,
      runId: item.sourceRunId,
      href: `/signals/${row.signalId}`,
      text: paragraphs([
        `## Insight: ${markdownInline(item.statement)}`,
        field("Implication", item.implications),
        `Claim support now: ${item.support.replace("_", " ")}.`,
        claims.length > 0 && claims.join("\n"),
        !!found.signal.sourceUrl &&
          `Source: ${markdownInline(found.signal.sourceUrl)}`,
      ]),
    };
  }

  /** A version that corrected an earlier one, with what it replaced. */
  async function claim(projectId: string, id: string, version: number) {
    const [row] = await db
      .select({ signalId: signals.id })
      .from(signalClaims)
      .innerJoin(signals, eq(signals.id, signalClaims.signalId))
      .where(and(eq(signalClaims.id, id), eq(signals.projectId, projectId)));
    if (!row) return null;
    const found = await createSignalStore(db).get(
      { workspaceId, projectId },
      row.signalId,
    );
    // Newest first.
    const versions = found?.claims.find((entry) => entry.id === id)?.versions;
    const at = versions?.findIndex((entry) => entry.version === version) ?? -1;
    const item = versions?.[at];
    const before = versions?.[at + 1];
    if (!found || !item?.reason || !before) return null;
    const latest = versions[0]!;
    return {
      label: `Claim, version ${version}, from ${found.signal.title || "an untitled signal"}`,
      outside: item.status !== "supported" || latest.status !== "supported",
      model: item.model,
      runId: item.sourceRunId,
      href: `/signals/${row.signalId}`,
      text: paragraphs([
        `## Corrected claim, version ${version}`,
        field("Before", before.statement),
        field("Now", item.statement),
        field("Reason for the correction", item.reason),
        `Check status: ${item.status}.`,
        // Changes the text, so that a proposal shows its source as changed.
        latest !== item &&
          `The claim was corrected again: version ${latest.version} is ${latest.status}.`,
        !!found.signal.sourceUrl &&
          `Source: ${markdownInline(found.signal.sourceUrl)}`,
      ]),
    };
  }

  async function decision(projectId: string, id: string, seq: number) {
    const found = await createOpportunityStore(db).get(projectId, id);
    const item = found?.decisions.find((entry) => entry.seq === seq);
    if (!found || !item) return null;
    return {
      label: `Decision ${seq} on ${found.name}`,
      outside: found.origin?.outside ?? false,
      model: found.origin?.model ?? false,
      runId: null,
      href: `/opportunities/${id}`,
      text: paragraphs([
        `## Decision: ${markdownInline(found.name)}`,
        `Changed from ${item.from} to ${item.to}.`,
        field("Rationale", item.rationale),
        item.alternatives
          ? field("Alternatives considered", item.alternatives)
          : "Alternatives considered: none recorded.",
      ]),
    };
  }

  async function experiment(projectId: string, id: string) {
    const [row] = await db
      .select({ opportunityId: experiments.opportunityId })
      .from(experiments)
      .innerJoin(opportunities, eq(opportunities.id, experiments.opportunityId))
      .where(
        and(
          eq(experiments.id, id),
          eq(experiments.state, "completed"),
          eq(opportunities.projectId, projectId),
        ),
      );
    if (!row) return null;
    const found = await createOpportunityStore(db).get(
      projectId,
      row.opportunityId,
    );
    const item = found?.experiments.find((entry) => entry.id === id);
    if (!found || !item) return null;
    const hypothesis = found.hypotheses.find(
      (entry) => entry.id === item.hypothesisId,
    )!;
    const observations = item.observations.map(
      (entry) =>
        `- ${entry.observedOn}, ${entry.kind}: ${markdownInline(entry.what)} (source: ${markdownInline(entry.source)}${entry.quantity === null ? "" : `; quantity ${entry.quantity}`})`,
    );
    return {
      label: `Experiment on ${found.name}`,
      outside: found.origin?.outside ?? false,
      model: found.origin?.model ?? false,
      runId: null,
      href: `/opportunities/${row.opportunityId}`,
      text: paragraphs([
        `## Experiment: ${markdownInline(found.name)}`,
        field("Hypothesis", hypothesis.statement),
        field("Measure", item.measure),
        field("Success threshold", item.successThreshold),
        `Outcome: ${item.outcome!.replace("_", " ")}.`,
        observations.length > 0
          ? `Observations:\n\n${observations.join("\n")}`
          : "Observations: none recorded.",
      ]),
    };
  }

  return async function read(
    projectId: string,
    ref: RecordRef,
  ): Promise<RecordText | null> {
    if ((ref.seq !== undefined) !== isNumbered(ref.record)) return null;
    const found =
      ref.record === "insight"
        ? await insight(projectId, ref.id)
        : ref.record === "experiment"
          ? await experiment(projectId, ref.id)
          : ref.record === "claim"
            ? await claim(projectId, ref.id, ref.seq!)
            : await decision(projectId, ref.id, ref.seq!);
    return found && { ...found, sha256: textHash(found.text) };
  };
}
