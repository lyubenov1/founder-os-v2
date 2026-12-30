import { DIMENSIONS } from "./signal-rules.js";
import type { SignalDetail } from "./signals.js";

/*
 * One signal as Markdown. Everything the owner or the source wrote is escaped
 * or fenced, so none of it becomes markup or a link.
 */

const ticks = (value: string) =>
  (value.match(/`+/g) ?? []).reduce(
    (most, run) => Math.max(most, run.length),
    0,
  );

/** A value on one line. Addresses go in a code span: some viewers link them bare. */
export function markdownInline(value: string) {
  const flat = value.replace(/\s+/g, " ").trim();
  if (/:\/\/|www\.|@|mailto:|xmpp:/i.test(flat)) {
    const fence = "`".repeat(ticks(flat) + 1);
    return `${fence} ${flat} ${fence}`;
  }
  return flat.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

/** Longer text, kept as written inside a fence it cannot close. */
export function markdownBlock(value: string) {
  const fence = "`".repeat(Math.max(3, ticks(value) + 1));
  return `${fence}text\n${value}\n${fence}`;
}

/** The label of accepted model text, with the run if this very text has one. */
const modelText = (item: { model: boolean; sourceRunId: string | null }) =>
  item.model
    ? [
        `May contain a model's words.${item.sourceRunId ? ` Accepted from run ${item.sourceRunId}.` : ""}`,
      ]
    : [];

export function signalMarkdown(
  detail: SignalDetail,
  linked: {
    name: string;
    role: string;
    insightId: string | null;
    origin: { model: boolean; outside: boolean } | null;
  }[] = [],
) {
  const { signal, claims, assessments, insights } = detail;
  const out: string[] = [];
  const add = (...blocks: string[]) => out.push(...blocks);
  const field = (name: string, value: string | null) => {
    if (value) add(`- ${name}: ${markdownInline(value)}`);
  };

  add(`# ${markdownInline(signal.title || "Untitled signal")}`);
  field("State", signal.state);
  field("Captured", signal.createdAt);
  field("Source", signal.sourceUrl);
  field("Author", signal.author);
  field("Published", signal.publishedOn);
  field("SHA-256", signal.sha256);
  if (signal.question) add("## Question", markdownBlock(signal.question));
  add("## Original text", markdownBlock(signal.content));

  add("## Claims");
  if (claims.length === 0) add("None.");
  for (const [index, claim] of claims.entries()) {
    add(`### Claim ${index + 1}`);
    for (const version of claim.versions) {
      add(
        `Version ${version.version}: ${version.kind}, ${version.status}`,
        ...modelText(version),
        markdownBlock(version.statement),
      );
      if (version.excerpt) add("Excerpt:", markdownBlock(version.excerpt));
      if (version.reason) {
        add("Reason for correction:", markdownBlock(version.reason));
      }
      for (const evidence of version.evidence) {
        add(
          `Evidence${evidence.stance ? ` (${evidence.stance})` : ""}:`,
          markdownBlock(evidence.note),
        );
        if (evidence.url) add(markdownInline(evidence.url));
      }
    }
  }

  add("## Assessments");
  if (assessments.length === 0) add("None.");
  else
    add(
      "Scores are the owner's judgment of the signal, not a probability of success.",
    );
  for (const assessment of assessments) {
    add(
      `### Version ${assessment.version}: ${assessment.verdict.replaceAll("_", " ")}`,
      ...modelText(assessment),
      assessment.mean === null
        ? "Not scored."
        : `Weighted score ${assessment.mean} of 10, over ${assessment.coverage}% of the weight.`,
      markdownBlock(assessment.summary),
    );
    if (assessment.limitations) {
      add("Limitations:", markdownBlock(assessment.limitations));
    }
    for (const dimension of DIMENSIONS) {
      const entry = assessment.scores[dimension];
      add(
        `${dimension} (weight ${assessment.weights[dimension]}%): ${entry ? entry.score : "unknown"}`,
      );
      if (entry) add(markdownBlock(entry.reason));
    }
  }

  add("## Linked opportunities");
  if (linked.length === 0) add("None.");
  for (const link of linked) {
    const labels = [
      ...(link.origin?.model ? [" May contain a model's words."] : []),
      ...(link.origin?.outside
        ? [" From a captured signal, not verified."]
        : []),
    ];
    add(
      `- ${markdownInline(link.name)} (${link.role}${link.insightId ? ", through an insight" : ""})${labels.length > 0 ? "." : ""}${labels.join("")}`,
    );
  }

  add("## Insights");
  if (insights.length === 0) add("None.");
  for (const insight of insights) {
    add(
      `### ${markdownInline(insight.statement)}`,
      ...modelText(insight),
      `Claim support now: ${insight.support.replace("_", " ")}.`,
      "Implications:",
      markdownBlock(insight.implications),
    );
    if (insight.tags.length > 0) {
      add(`Tags: ${insight.tags.map(markdownInline).join(", ")}`);
    }
    for (const claim of insight.claims) {
      add(`- ${markdownInline(claim.statement)} (${claim.status})`);
    }
  }
  return `${out.join("\n\n")}\n`;
}
