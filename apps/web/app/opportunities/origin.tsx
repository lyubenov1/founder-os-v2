import type { Origin } from "@founderos/agents";
import { originLabels } from "../../src/signals/client";

/** The labels of a text shown in a list. */
export const OriginLabels = ({
  origin,
}: {
  origin: Pick<Origin, "model" | "outside"> | null;
}) => originLabels(origin).map((text) => <p key={text}>{text}.</p>);

/** The labels of an opportunity or venture, with what it was started from. */
export function OriginNote({
  origin,
  query,
}: {
  origin: Origin | null;
  /** Names the project. */
  query: string;
}) {
  return (
    origin && (
      <p>
        {originLabels(origin).join(". ")}. It goes back to{" "}
        <a
          className="provider-link"
          href={`/signals/${origin.signalId}${query}`}
        >
          {origin.insightId ? "an insight of this signal" : "this signal"}
        </a>
        .
      </p>
    )
  );
}
