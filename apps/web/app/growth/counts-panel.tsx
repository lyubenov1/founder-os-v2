import { shareText, type Subject } from "../../src/growth/client";

/** Plain counts of the recorded interactions, each with what it is a part of. */
export function CountsPanel({ subjects }: { subjects: readonly Subject[] }) {
  return (
    <section className="panel detail-panel" aria-label="Counts">
      <p>
        Time window: everything recorded so far. A lead counts once. It is
        contacted when a sent message is recorded; what followed is counted from
        the day of its first message, as a part of the contacted leads. N/A
        means that there is nothing to divide by.
      </p>
      {subjects.length === 0 ? (
        <p>No validated opportunity or venture yet, so nothing to count.</p>
      ) : (
        subjects.map(({ id, name, ventureId, counts }) => {
          const ofContacted = (part: number) =>
            shareText(part, counts.contacted);
          const facts = {
            Leads: counts.leads,
            "Contacted, of leads": shareText(counts.contacted, counts.leads),
            "Replied, of contacted": ofContacted(counts.replied),
            "Positive reply, of contacted": ofContacted(counts.positive),
            "Meeting, of contacted": ofContacted(counts.meetings),
            "Converted, of contacted": ofContacted(counts.converted),
            "Opted out, of contacted": ofContacted(counts.optedOut),
            "First and last day counted": counts.from
              ? `${counts.from} to ${counts.to}`
              : "N/A",
          };
          return (
            <article key={id} className="experiment" aria-label={name}>
              <h3>
                {name} ({ventureId ? "venture" : "opportunity"})
              </h3>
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
