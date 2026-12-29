"use client";

import { useState, type ReactNode } from "react";
import {
  DIMENSION_LABELS,
  label,
  type Analysis,
  type Claim,
  type Detail,
} from "../../src/signals/client";
import { AssessmentForm } from "./assessment-form";
import { ClaimForm } from "./claim-form";
import { InsightForm } from "./insight-form";

type Draft = NonNullable<Analysis["draft"]>;
type Save = (input: unknown) => Promise<string | null>;

/** A button that opens a form, which closes once it is saved. */
function EditAndSave({
  name,
  children,
}: {
  /** What is saved, for a screen reader. */
  name: string;
  children: (close: (error: string | null) => string | null) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="secondary-button"
        aria-expanded={open}
        aria-label={`${open ? "Cancel" : "Edit and save"}: ${name}`}
        onClick={() => setOpen(!open)}
      >
        {open ? "Cancel" : "Edit and save"}
      </button>
      {open &&
        children((error) => {
          if (!error) setOpen(false);
          return error;
        })}
    </>
  );
}

/** Saves a draft claim as a new claim, or as a version of one there is. */
function DraftClaimForm({
  draft,
  runId,
  claims,
  busy,
  onSave,
}: {
  draft: Draft["claims"][number];
  runId: string;
  claims: Claim[];
  busy: boolean;
  onSave: (claimId: string | null, input: unknown) => Promise<string | null>;
}) {
  /** A copy, so a newer version is replaced only after it was chosen again. */
  const [target, setTarget] = useState<Claim | "new" | null>(
    () => claims.find((claim) => claim.id === draft.id) ?? "new",
  );
  const [used] = useState(target !== "new");
  const claim = target === "new" || target === null ? undefined : target;
  return (
    <>
      {claims.length > 0 && (
        <label>
          Save as{" "}
          <select
            value={claim?.id ?? (target === null ? "" : "new")}
            onChange={(event) =>
              setTarget(
                claims.find((entry) => entry.id === event.target.value) ??
                  "new",
              )
            }
          >
            {target === null && (
              <option value="" disabled>
                Choose…
              </option>
            )}
            <option value="new">A new claim</option>
            {claims.map((entry) => (
              <option key={entry.id} value={entry.id}>
                A new version of: {entry.versions[0]!.statement.slice(0, 80)}
              </option>
            ))}
          </select>
        </label>
      )}
      {target === null && (
        <p role="alert">
          That claim was corrected meanwhile. Read it below, then choose again.
        </p>
      )}
      <ClaimForm
        {...(claim && { claim })}
        start={{
          sourceRunId: runId,
          id: used ? null : draft.id,
          statement: draft.statement,
          excerpt: draft.excerpt,
          kind: draft.kind,
        }}
        busy={busy || target === null}
        onSave={async (input) => {
          const error = await onSave(claim?.id ?? null, input);
          if (error === "stale") setTarget(null);
          return error;
        }}
      />
    </>
  );
}

function ShownOnly({ title, items }: { title: string; items: string[] }) {
  return (
    <>
      <h4>{title}</h4>
      {items.length === 0 ? (
        <p>None.</p>
      ) : (
        <ul>
          {items.map((item, index) => (
            <li key={index} className="signal-text">
              {item}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** A finished reply, part by part. Only what the owner saves is stored. */
export function DraftView({
  runId,
  draft,
  detail,
  busy,
  send,
}: {
  runId: string;
  draft: Draft;
  detail: Detail;
  busy: boolean;
  send: (path: string, body: unknown, note: string) => Promise<string | null>;
}) {
  const { claims, assessments, insights } = detail;
  const saved = {
    assessment: assessments.some((entry) => entry.sourceRunId === runId),
    insights: insights.filter((entry) => entry.sourceRunId === runId).length,
  };
  const saveAssessment: Save = (input) =>
    send("/assessments", input, "Assessment saved from the draft.");
  return (
    <div className="analysis-draft">
      <h3>Drafted assessment: {label(draft.verdict)}</h3>
      <p className="signal-text">{draft.summary}</p>
      <ul>
        {draft.scores.map((entry) => (
          <li key={entry.dimension} className="signal-text">
            {DIMENSION_LABELS[entry.dimension]}: {entry.score ?? "unknown"}.{" "}
            {entry.reason}
          </li>
        ))}
      </ul>
      {saved.assessment && <p>Saved from this draft before.</p>}
      <EditAndSave name="drafted assessment">
        {(close) => (
          <AssessmentForm
            weights={detail.weights}
            current={assessments[0]?.version ?? 0}
            start={{
              sourceRunId: runId,
              verdict: draft.verdict,
              summary: draft.summary,
              scores: Object.fromEntries(
                draft.scores.map(({ dimension, score, reason }) => [
                  dimension,
                  { score: score === null ? "" : String(score), reason },
                ]),
              ),
            }}
            busy={busy}
            onSave={async (input) => close(await saveAssessment(input))}
          />
        )}
      </EditAndSave>

      <h3>Drafted claims</h3>
      {draft.claims.length === 0 && <p>None.</p>}
      <ol className="document-list">
        {draft.claims.map((entry) => (
          <li key={entry.id}>
            <p className="signal-text">{entry.statement}</p>
            <p>
              {label(entry.kind)} · {entry.status}
              {claims.some((claim) => claim.id === entry.id) &&
                " · saved from this draft before"}
            </p>
            {entry.excerpt && (
              <blockquote className="signal-text">{entry.excerpt}</blockquote>
            )}
            {entry.excerptDropped && (
              <p>
                The reply quoted words that are not in the original. The quote
                was left out.
              </p>
            )}
            {entry.limitations && (
              <p className="signal-text">Limitations: {entry.limitations}</p>
            )}
            <EditAndSave name={entry.statement}>
              {(close) => (
                <DraftClaimForm
                  draft={entry}
                  runId={runId}
                  claims={claims}
                  busy={busy}
                  onSave={async (claimId, input) =>
                    close(
                      await send(
                        claimId ? `/claims/${claimId}` : "/claims",
                        input,
                        claimId
                          ? "Saved as a new version. The earlier version is kept."
                          : "Claim saved from the draft.",
                      ),
                    )
                  }
                />
              )}
            </EditAndSave>
          </li>
        ))}
      </ol>

      <h3>Drafted insights</h3>
      {draft.insights.length === 0 && <p>None.</p>}
      {saved.insights > 0 && (
        <p>Insights saved from this draft before: {saved.insights}.</p>
      )}
      <ul className="document-list">
        {draft.insights.map((entry, index) => (
          <li key={index}>
            <p className="signal-text">{entry.statement}</p>
            <p className="signal-text">{entry.implications}</p>
            {entry.claimIds.length > 0 && (
              <p>
                Rests on drafted claims{" "}
                {entry.claimIds
                  .map((id) => draft.claims.findIndex((c) => c.id === id) + 1)
                  .join(", ")}
                . Save those first to link them.
              </p>
            )}
            <EditAndSave name={entry.statement}>
              {(close) => (
                <InsightForm
                  claims={claims}
                  start={{
                    sourceRunId: runId,
                    statement: entry.statement,
                    implications: entry.implications,
                    claimIds: entry.claimIds.filter((id) =>
                      claims.some((claim) => claim.id === id),
                    ),
                  }}
                  busy={busy}
                  onSave={async (input) =>
                    close(
                      await send(
                        "/insights",
                        input,
                        "Insight saved from the draft.",
                      ),
                    )
                  }
                />
              )}
            </EditAndSave>
          </li>
        ))}
      </ul>

      <h3>Shown only, not saved anywhere</h3>
      <h4>Possible opportunities</h4>
      {draft.opportunities.length === 0 && <p>None.</p>}
      <ul>
        {draft.opportunities.map((entry, index) => (
          <li key={index} className="signal-text">
            {`Customer: ${entry.customer}\nProblem: ${entry.problem}\nProposed solution: ${entry.proposedSolution}`}
            {entry.assumptions.length > 0 &&
              `\nAssumptions: ${entry.assumptions.join("; ")}`}
          </li>
        ))}
      </ul>
      <ShownOnly title="Actions" items={draft.actions} />
      <ShownOnly title="Limitations" items={draft.limitations} />
    </div>
  );
}
