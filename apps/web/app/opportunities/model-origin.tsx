import type { ModelOrigin } from "@founderos/agents";
import { MODEL_WORDS } from "../../src/signals/client";

/** The label of an opportunity or venture, with the insight it goes back to. */
export function ModelOriginNote({
  origin,
  query,
}: {
  origin: ModelOrigin | null;
  /** Names the project. */
  query: string;
}) {
  return (
    origin && (
      <p>
        {MODEL_WORDS}: it goes back to{" "}
        <a
          className="provider-link"
          href={`/signals/${origin.signalId}${query}`}
        >
          an insight with that label
        </a>
        .
      </p>
    )
  );
}
