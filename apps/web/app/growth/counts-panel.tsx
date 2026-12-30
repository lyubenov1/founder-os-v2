import { shareText, type Subject } from "../../src/growth/client";
import { MODEL_WORDS } from "../../src/signals/client";

/** Plain counts of the recorded interactions, each with what it is a part of. */
export function CountsPanel({ subjects }: { subjects: readonly Subject[] }) {
  return (
    <section className="panel detail-panel" aria-label="Counts">
      <p>
        Time window: everything recorded so far, as corrected. A lead counts
        once, by what came first: your message, or that they wrote on their own.
        What followed is counted from that day, as a part of the same group. N/A
        means that there is nothing to divide by.
      </p>
      {subjects.length === 0 ? (
        <p>No validated opportunity or venture yet, so nothing to count.</p>
      ) : (
        subjects.map(({ id, name, ventureId, modelOrigin, counts }) => {
          const ofContacted = (part: number) =>
            shareText(part, counts.contacted);
          const facts = {
            Leads: counts.leads,
            "Contacted by you first, of leads": shareText(
              counts.contacted,
              counts.leads,
            ),
            "Replied, of contacted": ofContacted(counts.replied),
            "Positive reply, of contacted": ofContacted(counts.positive),
            "Meeting, of contacted": ofContacted(counts.meetings),
            "Converted, of contacted": ofContacted(counts.converted),
            "Opted out, of contacted": ofContacted(counts.optedOut),
            "Wrote first, of leads": shareText(counts.inbound, counts.leads),
            "Converted, of those who wrote first": shareText(
              counts.inboundConverted,
              counts.inbound,
            ),
            "First and last day counted": counts.from
              ? `${counts.from} to ${counts.to}`
              : "N/A",
          };
          return (
            <article key={id} className="experiment" aria-label={name}>
              <h3>
                {name} ({ventureId ? "venture" : "opportunity"})
              </h3>
              {modelOrigin && <p>{MODEL_WORDS}.</p>}
              <dl className="history-facts">
                {Object.entries(facts).map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </article>
          );
        })
      )}
    </section>
  );
}
