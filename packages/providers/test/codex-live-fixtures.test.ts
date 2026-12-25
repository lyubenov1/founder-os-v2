import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyCodexError,
  codexApprovalResponse,
  encodeCodexRequestId,
  readCodexErrorInfo,
  type ProviderError,
} from "../src/index.js";

/*
 * What the redacted live recordings (codex-cli 0.174.0) show by themselves.
 * The worker's Codex tests replay them through the real adapter.
 */

const lifecycleDir = fileURLToPath(
  new URL("../../../tests/fixtures/providers/codex/lifecycle", import.meta.url),
);

type Message = {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
};
type Fixture = {
  evidence: string;
  notes?: { exit?: unknown };
  transcript: { dir: "in" | "out"; msg: Message }[];
};

function load(name: string): Fixture {
  return JSON.parse(
    readFileSync(join(lifecycleDir, `${name}.json`), "utf8"),
  ) as Fixture;
}

const fixtureNames = readdirSync(lifecycleDir)
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.slice(0, -5));

const messages = (name: string, method: string) =>
  load(name).transcript.flatMap(({ msg }) =>
    msg.method === method ? [msg] : [],
  );

describe("live recordings", () => {
  it("covers every lifecycle fixture", () => {
    expect(fixtureNames.sort()).toEqual([
      "abrupt-disconnect",
      "account",
      "approval-accept",
      "approval-deny",
      "auth-missing",
      "auth-revoked",
      "file-approval-accept",
      "file-approval-deny",
      "harmless-tool",
      "interrupt",
      "permission-approval-deny",
      "process-exit",
      "protocol-errors",
      "restart-resume",
      "stream-followup",
      "token-refresh",
    ]);
    for (const name of fixtureNames) expect(load(name).evidence).toBe("live");
  });

  it("lose the turn with a process that exits cleanly", () => {
    expect(messages("process-exit", "turn/completed")).toEqual([]);
    // Exit code 0: only the supervisor's own termination intent shows the kill.
    expect(load("process-exit").notes?.exit).toEqual({ code: 0, signal: null });
  });

  it("never show the native unauthorized code or a usage limit", () => {
    for (const name of fixtureNames) {
      expect(JSON.stringify(load(name)), name).not.toMatch(
        /"unauthorized"|usageLimitExceeded|subscription_sharing/,
      );
    }
    // The rate-limit snapshots that did arrive report no limit reached.
    const limits = messages("stream-followup", "account/rateLimits/updated");
    expect(limits.length).toBeGreaterThan(0);
    for (const { params } of limits)
      expect(params!.rateLimits).toMatchObject({ rateLimitReachedType: null });
  });

  it("deny a command although the offered decisions omit decline", () => {
    const [request] = messages(
      "approval-deny",
      "item/commandExecution/requestApproval",
    );
    expect(request!.params!.availableDecisions).toBeInstanceOf(Array);
    expect(JSON.stringify(request!.params!.availableDecisions)).not.toContain(
      '"decline"',
    );
  });

  it("never triggered a permission approval", () => {
    expect(
      messages("permission-approval-deny", "item/permissions/requestApproval"),
    ).toEqual([]);
  });
});

it.each([
  ["permissions", "unverified"],
  ["user_input", "unverified"],
  ["other", "unsupported"],
] as const)("has no native answer to a %s approval", (kind, reason) => {
  for (const decision of ["approve_once", "deny"] as const)
    expect(codexApprovalResponse(kind, decision)).toEqual({
      status: "unsupported",
      kind,
      reason,
    });
});

describe("request ID encoding", () => {
  const int64Max = 2n ** 63n - 1n;
  const int64Min = -(2n ** 63n);
  const maxBase64Body = "é".repeat(47); // 94 UTF-8 bytes

  it.each([
    [0, "n:0"],
    [42, "n:42"],
    [-1, "n:-1"],
    [Number.MAX_SAFE_INTEGER, `n:${Number.MAX_SAFE_INTEGER}`],
    [Number.MIN_SAFE_INTEGER, `n:${Number.MIN_SAFE_INTEGER}`],
    [int64Max, `n:${int64Max}`],
    [int64Min, `n:${int64Min}`],
    ["abc-1", "s:abc-1"],
    ["42", "s:42"],
    ["", "b:"],
    ["request 1", "b:cmVxdWVzdCAx"],
    ["界/😀", null],
    ["\uFEFF", "b:77u_"],
    ["\uFEFFabc", "b:77u_YWJj"],
    ["abc\uFEFF", null],
    ["\uFFFD", "b:77-9"],
    [maxBase64Body, null],
    ["x".repeat(126), `s:${"x".repeat(126)}`],
  ] as const)("encodes %s", (id, expected) => {
    const encoded = encodeCodexRequestId(id);
    expect(encoded).not.toBeNull();
    if (expected !== null) expect(encoded).toBe(expected);
    // Every encoding is a valid providerRequestId.
    expect(encoded!.length).toBeLessThanOrEqual(128);
    expect(encoded).toMatch(/^[A-Za-z0-9._:-]+$/);
  });

  it("gives an integer one encoding, whichever type carries it", () => {
    expect(encodeCodexRequestId(7n)).toBe("n:7");
  });

  it.each([
    ["a fraction", 1.5],
    ["an unsafe number", Number.MAX_SAFE_INTEGER + 1],
    ["NaN", Number.NaN],
    ["a bigint above int64", int64Max + 1n],
    ["a bigint below int64", int64Min - 1n],
    ["a 95-byte unsafe string", "é".repeat(47) + "!"],
    ["a 127-character safe string", "x".repeat(127)],
    ["a lone high surrogate", "\uD800"],
    ["a lone low surrogate", "a\uDC00"],
    ["a reversed surrogate pair", "\uDE00\uD83D"],
    ["null", null],
    ["an object", {}],
    ["a boolean", true],
  ])("refuses %s", (_name, id) => {
    expect(encodeCodexRequestId(id)).toBeNull();
  });

  it("keeps a lone surrogate distinct from U+FFFD", () => {
    expect(encodeCodexRequestId("\uFFFD")).not.toBeNull();
    expect(encodeCodexRequestId("\uD800")).toBeNull();
  });
});

describe("readCodexErrorInfo", () => {
  it.each([
    [
      "usageLimitExceeded",
      { nativeCode: "usageLimitExceeded", httpStatusCode: null },
    ],
    [
      { httpConnectionFailed: { httpStatusCode: 401 } },
      { nativeCode: "httpConnectionFailed", httpStatusCode: 401 },
    ],
    [
      { responseStreamDisconnected: { httpStatusCode: null } },
      { nativeCode: "responseStreamDisconnected", httpStatusCode: null },
    ],
    [
      { a: 1, b: 2 },
      { nativeCode: null, httpStatusCode: null },
    ],
    [null, { nativeCode: null, httpStatusCode: null }],
    [["x"], { nativeCode: null, httpStatusCode: null }],
    [
      { httpConnectionFailed: { httpStatusCode: "401" } },
      { nativeCode: "httpConnectionFailed", httpStatusCode: null },
    ],
  ] as const)("reads %j", (info, expected) => {
    expect(readCodexErrorInfo(info)).toEqual(expected);
  });

  it("keeps a classification without a status code unchanged", () => {
    const error: ProviderError = classifyCodexError({
      nativeCode: "httpConnectionFailed",
      message: "x",
    });
    expect(error).toMatchObject({
      code: "temporarily_unavailable",
      retryable: true,
    });
  });
});
