import type { ConversationRejection } from "@founderos/agents";
import { failure } from "../route-guard";

/* How the conversation store's refusals are answered. */

const statusForConversationRejection = {
  invalid_input: 400,
  not_found: 404,
  parent_not_final: 409,
  scope_conflict: 409,
  invalid_history: 400,
  history_too_large: 400,
  live_isolation_unverified: 409,
  constraint_required: 409,
  constraint_unavailable: 409,
  constraints_too_large: 409,
  turn_too_large: 409,
  context_changed: 409,
  already_started: 409,
  document_unavailable: 409,
} as const satisfies Record<ConversationRejection, number>;

const contextMessages: Partial<Record<ConversationRejection, string>> = {
  constraint_required: "A constraint cannot be left out of a turn.",
  constraint_unavailable:
    "A constraint document is not available, so no turn can start. Restore it or unmark it on the Documents page.",
  constraints_too_large:
    "The constraints are over the limit of 20 documents and 64 KiB. Unmark some on the Documents page.",
  context_changed:
    "The documents to include changed, so nothing was sent. Check the context, then send again.",
  already_started:
    "An earlier request was already started, with another provider or other documents. It is in the list; send again to start one with these.",
  document_unavailable:
    "A chosen document is no longer available. Check the context and send again.",
};

export const liveIsolationMessage =
  "Live providers are off while this workspace has more than one project.";

/** `message` replaces the usual sentence for the reason, if there is one. */
export function conversationRefusal(
  reason: ConversationRejection,
  message = contextMessages[reason],
) {
  return failure(
    statusForConversationRejection[reason],
    reason,
    message === undefined ? {} : { message },
  );
}

/** The answer to a refused new turn. */
export function turnRefusal(reason: ConversationRejection) {
  return reason === "live_isolation_unverified"
    ? failure(409, "provider_unavailable", { message: liveIsolationMessage })
    : conversationRefusal(reason);
}
