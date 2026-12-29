"use client";

import { useState } from "react";
import type { Claim } from "../../src/signals/client";
import { useUnsavedWarning } from "../../src/signals/unsaved";
import { RefusedEntry, useEntry } from "./claim-form";

/** What an insight is written from: a draft of the reply of a run. */
export type InsightStart = {
  sourceRunId: string;
  statement: string;
  implications: string;
  claimIds: string[];
};

export function InsightForm({
  claims,
  start,
  busy,
  onSave,
}: {
  claims: Claim[];
  start?: InsightStart;
  busy: boolean;
  onSave: (input: unknown) => Promise<string | null>;
}) {
  const [statement, setStatement] = useState(start?.statement ?? "");
  const [implications, setImplications] = useState(start?.implications ?? "");
  const [tags, setTags] = useState("");
  const [claimIds, setClaimIds] = useState<string[]>(start?.claimIds ?? []);
  const entry = useEntry();
  useUnsavedWarning(
    start
      ? tags !== "" ||
          statement !== start.statement ||
          implications !== start.implications ||
          claimIds.join() !== start.claimIds.join()
      : Boolean(statement || implications || tags) || claimIds.length > 0,
  );
  function clear() {
    setStatement("");
    setImplications("");
    setTags("");
    setClaimIds([]);
  }
  return (
    <form
      className="signal-form"
      onSubmit={(event) => {
        event.preventDefault();
        void entry
          .send((id) =>
            onSave({
              id,
              statement,
              implications,
              tags: tags
                .split(",")
                .map((tag) => tag.trim())
                .filter(Boolean),
              claimIds,
              ...(start && { sourceRunId: start.sourceRunId }),
            }),
          )
          .then((saved) => {
            if (saved) clear();
          });
      }}
    >
      <label>
        Insight
        <textarea
          rows={2}
          required
          maxLength={2000}
          value={statement}
          onChange={(event) => setStatement(event.target.value)}
        />
      </label>
      <label>
        What it implies
        <textarea
          rows={2}
          required
          maxLength={4000}
          value={implications}
          onChange={(event) => setImplications(event.target.value)}
        />
      </label>
      <label>
        Tags, separated by commas (up to 10)
        <input value={tags} onChange={(event) => setTags(event.target.value)} />
      </label>
      {claims.length > 0 && (
        <fieldset>
          <legend>Claims it rests on</legend>
          {claims.map((claim) => (
            <label key={claim.id} className="signal-check">
              <input
                type="checkbox"
                checked={claimIds.includes(claim.id)}
                onChange={(event) =>
                  setClaimIds((all) =>
                    event.target.checked
                      ? [...all, claim.id]
                      : all.filter((id) => id !== claim.id),
                  )
                }
              />{" "}
              {claim.versions[0]!.statement}
            </label>
          ))}
        </fieldset>
      )}
      <button type="submit" className="primary-button" disabled={busy}>
        Save insight
      </button>
      {entry.refused && (
        <RefusedEntry
          onClear={() => {
            clear();
            entry.clear();
          }}
        />
      )}
    </form>
  );
}
