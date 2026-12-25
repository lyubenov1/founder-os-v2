// The retained Codex recordings are published evidence: they must stay free of
// account data and must keep saying what was observed live and what failed.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const directory = fileURLToPath(
  new URL("./fixtures/providers/codex/lifecycle/", import.meta.url),
);

/** Every recording, with the checks that failed when it was made. */
const recordings: Record<string, string[]> = {
  "abrupt-disconnect.json": [],
  "account.json": [],
  "approval-accept.json": [],
  "approval-deny.json": [],
  "auth-missing.json": [],
  "auth-revoked.json": [],
  "file-approval-accept.json": [],
  "file-approval-deny.json": [],
  "harmless-tool.json": [],
  "interrupt.json": [],
  "permission-approval-deny.json": [
    "a permission approval was requested",
    "request bound to the active thread and turn",
    "denied with an empty grant; serverRequest/resolved followed",
  ],
  "process-exit.json": [],
  "protocol-errors.json": [],
  "restart-resume.json": [],
  "stream-followup.json": [],
  "token-refresh.json": [],
};

/** Matches a key whose value is not redacted, null or a boolean. */
const keyed = (key: string) =>
  new RegExp(`"${key}": (?!"<REDACTED>"|null|true|false)`, "i");

const privateData: Record<string, RegExp> = {
  jwt: /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/,
  "API key": /\bsk-[\w-]{16,}\b/,
  email: /\b[\w.%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  "private path": /\/Users\/|\/home\/|\/private\/|\/var\/folders\//,
  "request ID": /cf-ray: [0-9a-f]{8}|\breq_[A-Za-z0-9]{8,}\b/i,
  // Values without a recognisable shape are found by the name of their key.
  "account ID": keyed(
    String.raw`\w*(?:account|user|session|org|organization)_?id`,
  ),
  credential: keyed(
    String.raw`(?:\w*_?token|\w*(?:secret|password|authorization|cookie|api_?key|email))`,
  ),
  "machine or user name": keyed(
    String.raw`(?:(?:user|login|display|server|host|machine|computer|workspace)_?name|user_?agent|codex_?home)`,
  ),
  "process ID": /"processId": (?!"1000\d"|null)/,
  "native ID":
    /\b(?!00000000-0000-4000-8000-)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i,
  "recorded time":
    /"\w+At(?:Ms)?": 1\d{9}|\/sessions\/(?!2000\/)|"20(?!00)\d\d-\d\d-\d\dT/,
  "account usage":
    /"(?:usedPercent|resetsAt|balance|hasCredits|unlimited|planType)": (?!"<REDACTED>"|null)|"credits": \{/,
};

const leaks = (text: string) =>
  Object.keys(privateData).filter((name) => privateData[name]?.test(text));

const read = (file: string) => readFileSync(join(directory, file), "utf8");

type Recording = {
  evidence: string;
  checks: { name: string; pass: boolean; detail?: unknown }[];
  expectedFailures?: string[];
};

describe("retained Codex recordings", () => {
  it("are exactly the listed files", () => {
    const files = readdirSync(directory).filter((f) => f.endsWith(".json"));
    expect(files.sort()).toEqual(Object.keys(recordings).sort());
  });

  it.each(Object.keys(recordings))("%s is redacted", (file) => {
    expect(leaks(read(file))).toEqual([]);
  });

  // Assembled here so that no secret-shaped text is stored in the repository.
  it.each([
    ["jwt", ["eyJhbGciOiJI", "eyJzdWIiOiIx", "c2lnbmF0dXJl"].join(".")],
    ["API key", ["sk", "a".repeat(20)].join("-")],
    ["email", ["someone", "example.com"].join("@")],
    ["private path", ["", "Users", "someone"].join("/")],
    ["request ID", ["req", "0123456789"].join("_")],
    [
      "native ID",
      ["12345678", "1234", "4234", "8234", "123456789abc"].join("-"),
    ],
    ["request ID", ["CF-RAY: ", "0123ABCD"].join("")],
    ["private path", ["", "home", "someone"].join("/")],
    ["account ID", '"accountId": "user-abc"'],
    ["account ID", '"chatgptAccountId": "user-abc"'],
    ["account ID", '"chatgpt_account_id": "user-abc"'],
    ["account ID", '"organizationId": "org-abc"'],
    ["account ID", '"session_id": 12'],
    ["credential", '"accessToken": "opaque"'],
    ["credential", '"refresh_token": "rt_abc"'],
    ["credential", '"Authorization": "opaque"'],
    ["machine or user name", '"serverName": "someones-laptop"'],
    ["machine or user name", '"userName": "someone"'],
    ["machine or user name", '"userAgent": "client/1.0"'],
    ["machine or user name", '"codexHome": "/opt/codex"'],
    ["process ID", '"processId": "4242"'],
    ["recorded time", '"at": "2026-01-02T03:04:05Z"'],
    ["recorded time", '"startedAtMs": 1700000000000'],
    ["account usage", '"usedPercent": 12'],
  ])("finds a planted %s: %s", (name, planted) => {
    expect(leaks(`{ "text": "x", ${planted} }`)).toEqual([name]);
  });

  it.each(Object.entries(recordings))(
    "%s is live and declares its failed checks",
    (file, failed) => {
      const recording = JSON.parse(read(file)) as Recording;
      expect(recording.evidence).toBe("live");
      expect(
        recording.checks.filter((c) => !c.pass).map((c) => c.name),
      ).toEqual(failed);
      expect(recording.expectedFailures ?? []).toEqual(failed);
    },
  );

  it("keep the note on the result that was corrected after the run", () => {
    const { checks } = JSON.parse(
      read("file-approval-accept.json"),
    ) as Recording;
    const written = checks.find(
      (c) => c.name === "the approved file was written",
    );
    expect(written?.detail).toHaveProperty(
      "correctedAfterRun",
      expect.stringContaining("failed on the trailing period"),
    );
  });
});
