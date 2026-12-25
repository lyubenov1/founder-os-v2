import type { ChatMessage, ChatRun } from "../../src/chat/view";

/** Lets the owner choose which earlier messages a new provider session receives. */
export function HistoryPicker({
  messages,
  selected,
  onChange,
}: {
  messages: ChatMessage[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const choices = messages.filter((message) => message.status === "completed");
  if (choices.length === 0) return null;
  return (
    <details className="history-picker">
      <summary>Earlier messages to include ({selected.length})</summary>
      <p>
        A new provider session receives no earlier messages unless you select
        them for this turn. If the provider session continues, the selected
        messages are not sent; to send them, use "Branch from this reply" and
        select them there.
      </p>
      <ul role="list">
        {choices.map((message) => (
          <li key={message.id}>
            <label>
              <input
                type="checkbox"
                checked={selected.includes(message.id)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...selected, message.id]
                      : selected.filter((id) => id !== message.id),
                  )
                }
              />{" "}
              {message.role === "user" ? "You" : "Assistant"}:{" "}
              {message.content.slice(0, 80)}
            </label>
          </li>
        ))}
      </ul>
    </details>
  );
}

const who = (message: ChatMessage) =>
  message.role === "user" ? "You" : "Assistant";

/** Which earlier messages went with a sent message, from its stored selection. */
export function SentHistory({
  run,
  messages,
  position,
}: {
  run: ChatRun;
  messages: ChatMessage[];
  position: number;
}) {
  const included = messages.filter((message) =>
    run.includedMessageIds.includes(message.id),
  );
  if (included.length === 0) {
    return position > 1 && run.session === "new" ? (
      <p className="sent-history">No earlier messages were included.</p>
    ) : null;
  }
  const count = `${included.length} earlier ${included.length === 1 ? "message" : "messages"}`;
  return (
    <details className="sent-history">
      <summary>
        {run.session === "resumed"
          ? `Not sent: ${count}. This turn continued its native session.`
          : run.session === "new"
            ? `Included ${count}`
            : `Selected to include ${count}`}
      </summary>
      <ul role="list">
        {included.map((message) => (
          <li key={message.id}>
            {who(message)}: {message.content.slice(0, 80)}
          </li>
        ))}
      </ul>
    </details>
  );
}
