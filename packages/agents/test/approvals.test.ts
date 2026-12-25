import type { Database } from "@founderos/database/connection";
import { approvalRequestedEventSchema } from "@founderos/providers";
import { describe, expect, it } from "vitest";
import {
  approvalStates,
  canTransition,
  createApprovalStore,
  toApprovalRequestedEvent,
  type ApprovalRecord,
  type ApprovalRejectionLog,
} from "../src/approvals.js";

const record: ApprovalRecord = {
  id: "0b8f2a6e-4c1d-4e57-9a3b-1f2e3d4c5b6a",
  runId: "5d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  subjectKind: "provider_request",
  providerSessionId: "thr_1",
  providerTurnId: "turn_1",
  providerRequestId: "n:7",
  kind: "command",
  summary: "Run `ls` in the sandbox",
  actionHash: "a".repeat(64),
  preview: null,
  policyVersionId: "policy-1",
  riskTier: "R2",
  state: "pending",
  storedState: "pending",
  requestedAt: "2026-12-11T10:00:00.000Z",
  expiresAt: "2026-12-11T10:05:00.000Z",
  updatedAt: "2026-12-11T10:00:00.000Z",
  consumedAt: null,
};

describe("approval transitions", () => {
  it("allow exactly the approval state machine", () => {
    const allowed = approvalStates.flatMap((from) =>
      approvalStates
        .filter((to) => canTransition(from, to))
        .map((to) => `${from}->${to}`),
    );
    expect(allowed.sort()).toEqual(
      [
        "pending->approved",
        "pending->denied",
        "pending->expired",
        "pending->revoked",
        "approved->consumed",
        "approved->expired",
        "approved->revoked",
      ].sort(),
    );
  });
});

describe("toApprovalRequestedEvent", () => {
  it("produces a valid contract event bound to the record", () => {
    const event = toApprovalRequestedEvent(record);
    expect(approvalRequestedEventSchema.parse(event)).toEqual(event);
    expect(event).toMatchObject({
      runId: record.runId,
      providerSessionId: "thr_1",
      providerTurnId: "turn_1",
      payload: {
        approvalId: record.id,
        providerRequestId: "n:7",
        actionHash: record.actionHash,
        preview: null,
        expiresAt: record.expiresAt,
      },
    });
  });

  it("omits native IDs the record does not have", () => {
    const { providerSessionId, providerTurnId, ...bare } = record;
    void providerSessionId;
    void providerTurnId;
    const event = toApprovalRequestedEvent(bare);
    expect("providerSessionId" in event).toBe(false);
    expect("providerTurnId" in event).toBe(false);
  });
});

describe("input refusal", () => {
  // Malformed input is refused before any query, so no database is needed.
  const unusedDb = {} as Database;

  it("refuses malformed decisions and logs only identifiers", async () => {
    const logs: ApprovalRejectionLog[] = [];
    const store = createApprovalStore(unusedDb, {
      onRejection: (entry) => logs.push(entry),
    });
    const result = await store.decide(
      {
        contractVersion: 2,
        runId: record.runId,
        approvalId: record.id,
        providerRequestId: "n:7",
        actionHash: "A".repeat(64),
        // "approve_for_session" would widen the approval; the contract has no such value.
        decision: "approve_for_session" as "approve_once",
        decidedAt: "2026-12-11T10:01:00Z",
      },
      { kind: "owner", id: "1" },
    );
    expect(result).toEqual({ status: "rejected", reason: "invalid_input" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      operation: "decide",
      reason: "invalid_input",
      approvalId: record.id,
      runId: record.runId,
      actorKind: "owner",
    });
    expect(JSON.stringify(logs)).not.toMatch(/n:7|AAAA|approve_for_session/);
  });

  it("keeps untrusted identifiers out of the log", async () => {
    const logs: ApprovalRejectionLog[] = [];
    const store = createApprovalStore(unusedDb, {
      onRejection: (entry) => logs.push(entry),
    });
    await store.consume(
      {
        approvalId: "not-a-uuid\nforged log line",
        runId: record.runId,
        providerRequestId: "n:7",
        actionHash: record.actionHash,
      },
      { kind: "provider" },
    );
    expect(logs[0]).toMatchObject({
      reason: "invalid_input",
      approvalId: null,
    });
  });

  it("refuses deciders and revokers outside their roles", async () => {
    const store = createApprovalStore(unusedDb, { onRejection: () => {} });
    const decision = {
      contractVersion: 2 as const,
      runId: record.runId,
      approvalId: record.id,
      providerRequestId: "n:7",
      actionHash: record.actionHash,
      preview: null,
      decision: "approve_once" as const,
      decidedAt: "2026-12-11T10:01:00Z",
    };
    await expect(
      store.decide(decision, { kind: "provider" } as never),
    ).resolves.toMatchObject({ reason: "invalid_input" });
    await expect(
      store.revoke(record.id, { kind: "provider" } as never, "stop"),
    ).resolves.toMatchObject({ reason: "invalid_input" });
    await expect(
      store.request({
        runId: record.runId,
        providerRequestId: "n:7",
        kind: "command",
        summary: "x",
        actionHash: record.actionHash,
        preview: null,
        policyVersionId: "policy-1",
        riskTier: "R2",
        expiresInMs: 0,
      }),
    ).resolves.toMatchObject({ reason: "invalid_input" });
  });
});
