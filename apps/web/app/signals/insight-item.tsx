import {
  label,
  modelText,
  supportLabels,
  type Insight,
} from "../../src/signals/client";
import { LinkedOpportunities, type useLinks } from "./linked-opportunities";

export function InsightItem({
  insight,
  projectId,
  linked,
}: {
  insight: Insight;
  projectId: string;
  linked: ReturnType<typeof useLinks>;
}) {
  return (
    <>
      <strong className="signal-text">{insight.statement}</strong>{" "}
      <span className="status-badge">{supportLabels[insight.support]}</span>
      {modelText(insight) && <p>{modelText(insight)}</p>}
      <p className="signal-text">{insight.implications}</p>
      <p>
        <a
          className="provider-link"
          href={`/memory?project=${projectId}&record=insight&id=${insight.id}`}
          aria-label={`Propose as knowledge: ${insight.statement}`}
        >
          Propose as knowledge
        </a>
      </p>
      {insight.tags.length > 0 && <p>Tags: {insight.tags.join(", ")}</p>}
      {insight.claims.length === 0 ? (
        <p>No claims linked.</p>
      ) : (
        <ul>
          {insight.claims.map((claim) => (
            <li key={claim.id} className="signal-text">
              {claim.statement} ({label(claim.status)})
            </li>
          ))}
        </ul>
      )}
      <LinkedOpportunities
        {...linked}
        projectId={projectId}
        signalId={insight.signalId}
        insightId={insight.id}
        proposed={{
          name: insight.statement,
          problem: insight.implications,
        }}
      />
    </>
  );
}
