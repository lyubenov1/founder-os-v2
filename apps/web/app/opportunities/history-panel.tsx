import type { ReactNode } from "react";
import {
  dateTime,
  FIELD_LABELS,
  historyOrder,
  OUTCOME_LABELS,
  ROLE_LABELS,
  STAGE_LABELS,
  TYPE_LABELS,
  type HistoryEntry,
  type OpportunityDetail,
} from "../../src/opportunities/client";
import { insightLabels } from "../../src/signals/client";
import { linkName } from "./evidence-panel";
import { ExperimentSummary } from "./experiments-panel";
import { FieldList } from "./record-panel";
import { ScoreView } from "./score-panel";

/** Decisions, links, scores, revisions and experiment results, oldest first. */
export function HistoryPanel({
  found,
  projectId,
}: {
  found: OpportunityDetail;
  projectId: string;
}) {
  const entries: (HistoryEntry & { body: ReactNode })[] = [
    ...found.decisions.map((d) => ({
      at: d.createdAt,
      kind: "decision" as const,
      seq: d.seq,
      key: `decision-${d.seq}`,
      body: (
        <>
          <p>
            Decision: {STAGE_LABELS[d.from]} to {STAGE_LABELS[d.to]}
          </p>
          <p className="signal-text">Rationale: {d.rationale}</p>
          <p className="signal-text">
            Alternatives considered: {d.alternatives || "None recorded"}
          </p>
          <p>
            <a
              className="provider-link"
              href={`/memory?project=${projectId}&record=decision&id=${found.id}&seq=${d.seq}`}
              aria-label={`Propose as knowledge: decision ${d.seq}`}
            >
              Propose as knowledge
            </a>
          </p>
          {d.evidence && (
            <p>Confirmed evidence: {d.evidence.length} experiments</p>
          )}
        </>
      ),
    })),
    ...found.links.flatMap((link) => {
      const linked = {
        at: link.createdAt,
        kind: "link" as const,
        seq: 0,
        key: `link-${link.id}`,
        body: (
          <p>
            Linked ({ROLE_LABELS[link.role]?.toLowerCase()}): {linkName(link)}
            {link.note && `. ${link.note}`}
            {insightLabels(link.labels) && ` (${insightLabels(link.labels)})`}
          </p>
        ),
      };
      return link.removedAt === null
        ? [linked]
        : [
            linked,
            {
              at: link.removedAt,
              kind: "unlink" as const,
              seq: 0,
              key: `unlink-${link.id}`,
              body: <p>Removed the link: {linkName(link)}</p>,
            },
          ];
    }),
    ...found.scores.map((s) => ({
      at: s.createdAt,
      kind: "score" as const,
      seq: s.version,
      key: `score-${s.version}`,
      body: (
        <details>
          <summary>Score version {s.version}</summary>
          <ScoreView score={s} />
        </details>
      ),
    })),
    ...found.revisions.map((r) => ({
      at: r.createdAt,
      kind: "revision" as const,
      seq: r.seq,
      key: `revision-${r.seq}`,
      body: (
        <details>
          <summary>Record revision {r.seq}</summary>
          <FieldList labels={FIELD_LABELS} fields={r.fields} />
        </details>
      ),
    })),
    ...found.experiments
      .filter((e) => e.endedAt)
      .map((e) => ({
        at: e.endedAt!,
        kind: "experiment" as const,
        seq: 0,
        key: e.id,
        body: (
          <details>
            <summary>
              {TYPE_LABELS[e.type]} experiment {e.state}
              {e.outcome && `: ${OUTCOME_LABELS[e.outcome]}`}
            </summary>
            <ExperimentSummary experiment={e} />
          </details>
        ),
      })),
  ].sort(historyOrder);

  return (
    <section className="panel detail-panel" aria-label="History">
      <ol className="document-list">
        {entries.map((entry) => (
          <li key={entry.key}>
            <time dateTime={entry.at}>{dateTime(entry.at)}</time>
            {entry.body}
          </li>
        ))}
      </ol>
    </section>
  );
}
