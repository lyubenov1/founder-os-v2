import type {
  ContextStore,
  Conversation,
  Message,
  RunHistoryStore,
  RunRecord,
} from "@founderos/agents";
import { isTerminalRunState } from "@founderos/agents";
import {
  browserMessage,
  browserRun,
  browserRunContext,
  type Redact,
} from "../chat/projection";
import { createExportBudget, redactStrings } from "./export";
import { versionText } from "./view";

/*
 * A whole conversation as one JSON file: each branch with the message it
 * continues from and its own messages in order. Every field is named here.
 * Messages are read one at a time and reading stops at the size limit, so a
 * long conversation is never held in memory whole.
 */

type Source = {
  conversation: Conversation;
  outline: Awaited<ReturnType<RunHistoryStore["branchOutline"]>>;
  messageIndex: RunHistoryStore["messageIndex"];
  getMessage: (id: string) => Promise<Message | null>;
  getRun: (id: string) => Promise<RunRecord | null>;
  contexts: (runIds: string[]) => ReturnType<ContextStore["forRuns"]>;
  /** From `exportRedactor`; applied to every string in the file. */
  redact: Redact;
  exportedAt: string;
  maxBytes?: number;
};

function exportedTurn(
  run: RunRecord,
  reportedModelId: string | null,
  /** The session of the turn before it on its branch. */
  previousSession: string | null,
  context: ReturnType<typeof browserRunContext>,
  redact: Redact,
) {
  const seen = browserRun(run, redact);
  return {
    runId: seen.id,
    repeatsRunId: run.parentRunId,
    state: seen.state,
    providerId: seen.providerId,
    /** Null: none was chosen, so the provider used its default. */
    requestedModelId: seen.modelId,
    /** Null: the provider did not report one. */
    reportedModelId,
    billingMode: run.billingMode,
    agentVersionId: versionText(run.agentVersionId),
    policyVersionId: versionText(run.policyVersionId),
    queuedAt: seen.createdAt,
    startedAt: seen.startedAt,
    endedAt: seen.endedAt,
    error: seen.error,
    interruptCause: seen.interruptCause,
    sideEffects: seen.sideEffects,
    usage: seen.usage,
    /** Null: not known. Only a new session is sent the selected messages. */
    session:
      run.providerSessionId === null
        ? null
        : run.providerSessionId === previousSession
          ? "resumed"
          : "new",
    selectedEarlierMessageIds: seen.includedMessageIds,
    /** Null: not recorded. */
    context,
  };
}

export async function readConversationExport(source: Source) {
  const { conversation, outline, redact } = source;
  const budget = createExportBudget(source.maxBytes);
  const branches = [];
  let omittedMessages = 0;

  for (const branch of outline) {
    const head = {
      id: branch.id,
      parentBranchId: branch.parentBranchId,
      parentMessageId: branch.parentMessageId,
      createdAt: branch.createdAt.toISOString(),
      messageCount: branch.messageCount,
      omittedMessages: branch.messageCount,
    };
    if (!budget.take(head, 6)) {
      omittedMessages += branch.messageCount;
      continue;
    }
    const messages = [];
    const upTo = branch.lastPosition ?? 0;
    let after = 0;
    let previousSession: string | null = null;
    read: while (after < upTo) {
      const page = await source.messageIndex(branch.id, { after, upTo });
      if (page.length === 0) break;
      const contexts = await source.contexts(
        page.flatMap(({ runId }) => (runId === null ? [] : [runId])),
      );
      for (const entry of page) {
        after = entry.position;
        if (!budget.hasRoom(entry.bytes)) break read;
        let message = await source.getMessage(entry.id);
        const run =
          entry.runId === null ? null : await source.getRun(entry.runId);
        // The run ended between the two reads: its reply is final now.
        if (run && isTerminalRunState(run.state) && !message?.completedAt)
          message = await source.getMessage(entry.id);
        if (!message) throw new Error("A listed message is missing");
        const seen = browserMessage(message, redact);
        const exported = redactStrings(
          {
            id: seen.id,
            position: seen.position,
            role: seen.role,
            status: seen.status,
            ...(seen.status === "completed"
              ? {}
              : {
                  note: seen.completedAt
                    ? "This reply did not complete. Its text is what was received, and may be partial or empty."
                    : "This reply had not ended when the file was made. Its text is not included.",
                }),
            content: seen.content,
            createdAt: seen.createdAt,
            completedAt: seen.completedAt,
            /** The run that wrote a reply; null for the owner's messages. */
            turn: run
              ? exportedTurn(
                  run,
                  entry.reportedModelId,
                  previousSession,
                  browserRunContext(contexts.get(run.id), redact),
                  redact,
                )
              : null,
          },
          redact,
        );
        if (!budget.take(exported, 10)) break read;
        messages.push(exported);
        // A turn that never started is passed over, as when a session is chosen.
        if (run && run.startedAt !== null)
          previousSession = run.providerSessionId;
      }
    }
    const omitted = branch.messageCount - messages.length;
    omittedMessages += omitted;
    branches.push({ ...head, omittedMessages: omitted, messages });
  }

  const omittedBranches = outline.length - branches.length;
  return {
    format: "founderos-conversation",
    version: 1,
    exportedAt: source.exportedAt,
    truncated:
      omittedMessages > 0 || omittedBranches > 0
        ? {
            note: "This file was cut at its size limit. Each branch says how many of its last messages are missing; branches that did not fit are the newest.",
            omittedMessages,
            omittedBranches,
          }
        : null,
    conversation: {
      id: conversation.id,
      title: redact(conversation.title),
      /** Its text is not repeated here: the first message quotes it. */
      startedFromSignalId: conversation.signalId,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    },
    branches,
  };
}
