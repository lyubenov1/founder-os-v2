import type { ApprovalRecord, RunRecord } from "@founderos/agents";
import {
  browserRun,
  type BrowserEvent,
  type browserRunContext,
  type Redact,
} from "../chat/projection";
import { versionText } from "./view";

/*
 * One run as a JSON file. Every field is named here; events are the same
 * redacted projection the browser receives.
 */

const MAX_EXPORT_BYTES = 2 * 1024 * 1024;
const MAX_EXPORT_APPROVALS = 100;

/** A local folder the export names by a marker instead of its path. */
export type Place = { path: string; marker: string };

/**
 * The browser's redactor, after replacing the given folders. Its roots cover
 * both, so a folder split across streamed text is held back whole.
 */
export function exportRedactor(
  redact: Redact,
  places: readonly Place[],
): Redact {
  const ordered = [...places].sort((a, b) => b.path.length - a.path.length);
  const replace = (text: string) =>
    redact(
      ordered.reduce(
        (result, { path, marker }) => result.split(path).join(marker),
        text,
      ),
    );
  const roots = [...ordered.map(({ path }) => path), ...redact.roots].sort(
    (a, b) => b.length - a.length,
  );
  return Object.assign(replace, { roots });
}

function redactStrings<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value))
    return (value as unknown[]).map((item) => redactStrings(item, redact)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        redactStrings(item, redact),
      ]),
    ) as T;
  return value;
}

/** Keeps events in order until the size limit, and counts the rest. */
export function createEventBudget(maxBytes = MAX_EXPORT_BYTES) {
  const events: BrowserEvent[] = [];
  let bytes = 0;
  let full = false;
  return {
    events,
    /** False once the limit is reached; later events are not added. */
    add(event: BrowserEvent) {
      const size = Buffer.byteLength(JSON.stringify(event, null, 2)) + 16;
      full ||= bytes + size > maxBytes;
      if (full) return false;
      bytes += size;
      events.push(event);
      return true;
    },
  };
}

export function runExport(input: {
  run: RunRecord;
  context: ReturnType<typeof browserRunContext>;
  approvals: ApprovalRecord[];
  events: BrowserEvent[];
  /** From `exportRedactor`; applied to every string in the file. */
  redact: Redact;
  exportedAt: string;
}) {
  const { run, redact } = input;
  const seen = browserRun(run, redact);
  const approvals = input.approvals.slice(0, MAX_EXPORT_APPROVALS);
  const omittedEvents = Math.max(0, run.lastEventSeq - input.events.length);
  const omittedApprovals = input.approvals.length - approvals.length;
  return redactStrings(
    {
      format: "founderos-run",
      version: 1,
      exportedAt: input.exportedAt,
      truncated:
        omittedEvents > 0 || omittedApprovals > 0
          ? {
              note: "This file was cut at its size limit. The run's state and outcome below are complete.",
              omittedEvents,
              omittedApprovals,
            }
          : null,
      run: {
        id: seen.id,
        conversationId: seen.conversationId,
        state: seen.state,
        providerId: seen.providerId,
        modelId: seen.modelId,
        billingMode: run.billingMode,
        agentVersionId: versionText(run.agentVersionId),
        skillVersionIds: run.skillVersionIds,
        policyVersionId: versionText(run.policyVersionId),
        queuedAt: seen.createdAt,
        startedAt: seen.startedAt,
        endedAt: seen.endedAt,
        error: seen.error,
        interruptCause: seen.interruptCause,
        sideEffects: seen.sideEffects,
        /** Null or "unknown" values were not reported by the provider. */
        usage: seen.usage,
      },
      context: input.context,
      approvals: approvals.map((approval) => ({
        id: approval.id,
        kind: approval.kind,
        summary: approval.summary,
        preview: approval.preview,
        riskTier: approval.riskTier,
        state: approval.state,
        requestedAt: approval.requestedAt,
        expiresAt: approval.expiresAt,
      })),
      events: input.events,
    },
    redact,
  );
}
