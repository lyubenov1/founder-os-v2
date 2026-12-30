import { localWebConfig } from "@founderos/security";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  checkWeb,
  runDoctor,
  describeDatabaseError,
  staticChecks,
} from "../src/doctor.js";
import {
  checkPrerequisites,
  exposesLoopbackPorts,
  olderThan,
  pinnedVersions,
  pnpmFromUserAgent,
  versionIn,
} from "../src/prerequisites.js";
import { formatReport, summarize, type Check } from "../src/report.js";

const secret = "s3cret-local-password-value";

describe("describeDatabaseError", () => {
  it.each([
    [{ code: "ECONNREFUSED" }, /not reachable/, /pnpm db:up/],
    [{ code: "28P01" }, /rejected/, /runtime receipt/],
    [
      { code: "3D000" },
      /no database/,
      /^Starting it again does not create one/,
    ],
    [new Error("timeout exceeded when trying to connect"), /in time/, /Docker/],
    [{ code: "XX000" }, /SQLSTATE XX000/, /pnpm db:up/],
  ])("maps %o to guidance", (error, detail, action) => {
    const result = describeDatabaseError(error);
    expect(result.detail).toMatch(detail);
    expect(result.action).toMatch(action);
  });

  it("points at the verified container's logs, never bare Compose", () => {
    const at = (host: string) =>
      describeDatabaseError({ code: "XX000" }, { id: "abc123", host }).action;
    expect(at("unix:///run/docker.sock")).toBe(
      "Check the database container's logs with docker --host unix:///run/docker.sock logs abc123",
    );
    expect(at("unix:///a b/docker.sock")).toContain(
      "--host 'unix:///a b/docker.sock' logs",
    );
  });

  it("never repeats the driver's message", () => {
    const error = Object.assign(
      new Error(`password authentication failed: ${secret}`),
      { code: "28P01" },
    );
    expect(JSON.stringify(describeDatabaseError(error))).not.toContain(secret);
    const unknown = new Error(`connect to postgresql://u:${secret}@x failed`);
    expect(JSON.stringify(describeDatabaseError(unknown))).not.toContain(
      secret,
    );
  });
});

describe("checkWeb", () => {
  const web = localWebConfig({
    FOUNDEROS_WEB_PORT: "3006",
    FOUNDEROS_RUNTIME_WEB_ID: "this-checkout",
  });
  const respond = (identity?: string) =>
    (() =>
      Promise.resolve(
        new Response("<title>FounderOS</title>", {
          headers: identity ? { "X-FounderOS-Runtime": identity } : {},
        }),
      )) as typeof fetch;
  const refuse = (() =>
    Promise.reject(new TypeError("fetch failed"))) as typeof fetch;

  it("accepts this checkout's identity", async () => {
    const check = await checkWeb(web, true, respond("this-checkout"));
    expect(check.status).toBe("ok");
  });

  it("treats a stopped server as a warning unless it is expected", async () => {
    expect((await checkWeb(web, false, refuse)).status).toBe("warn");
    expect((await checkWeb(web, true, refuse)).status).toBe("fail");
  });

  it.each([undefined, "another-checkout"])(
    "fails when the port answers as %s, even with the FounderOS title",
    async (identity) => {
      const check = await checkWeb(web, false, respond(identity));
      expect(check.status).toBe("fail");
    },
  );
});

describe("runDoctor", () => {
  it("does not advise editing .env for settings the launcher supplies", async () => {
    const checks = await runDoctor({
      env: { FOUNDEROS_WEB_PORT: "not-a-port" },
      workspaceEnv: {},
      envFile: true,
      prerequisites: () => Promise.resolve([]),
    });
    for (const name of ["Database settings", "Web settings"])
      expect(checks.find((check) => check.name === name)).toMatchObject({
        status: "fail",
        action: expect.stringMatching(/^Editing \.env has no effect/) as string,
      });
    // Without a workspace setting nothing is guessed or inspected.
    expect(checks.find((check) => check.name === "Folder")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("is not set") as string,
    });
  });
});

describe("staticChecks", () => {
  it("says what is known about providers and claims nothing about their settings", () => {
    const checks = staticChecks();
    const providers = checks.filter((check) => check.group === "Providers");
    expect(providers.map((check) => check.name)).toEqual([
      "Codex App Server",
      "Claude Code",
      "Credentials",
    ]);
    expect(checks.every((check) => check.status === "info")).toBe(true);
    expect(providers[0]!.detail).toContain("not checked here");
    // Whether this Codex would run is known only when it runs.
    expect(providers[0]!.detail).not.toContain("Live Codex chat is off");
    expect(providers[1]!.detail).toBe(
      "Claude integration is not supported yet.",
    );
  });
});

describe("report", () => {
  const checks: Check[] = [
    { group: "A", name: "One", status: "ok", detail: "Fine." },
    {
      group: "A",
      name: "Two",
      status: "fail",
      detail: "Broken.",
      action: "Fix it.",
    },
    { group: "B", name: "Three", status: "warn", detail: "Hmm." },
    { group: "B", name: "Four", status: "info", detail: "Note." },
  ];

  it("counts outcomes", () => {
    expect(summarize(checks)).toEqual({ ok: 1, warn: 1, fail: 1 });
  });

  it("prints a group once when its checks are apart", () => {
    const text = formatReport([
      ...checks,
      { group: "A", name: "Five", status: "ok", detail: "Later." },
    ]);
    expect(text.match(/^A$/gm)).toHaveLength(1);
    expect(text.indexOf("Later.")).toBeLessThan(text.indexOf("\nB\n"));
  });

  it("groups checks and shows actions", () => {
    const text = formatReport(checks);
    expect(text).toContain("\nA\n  [  ok] One    Fine.");
    expect(text).toContain("[FAIL] Two    Broken.");
    expect(text).toContain("→ Fix it.");
    expect(text.trimEnd().endsWith("1 ok, 1 warning, 1 failure.")).toBe(true);
  });
});

describe("checkPrerequisites", () => {
  it("reports each tool from what it answers", async () => {
    // Stand-ins, so that the load of the computer does not matter.
    const bin = await mkdtemp(join(tmpdir(), "founderos-tools-"));
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await rm(bin, { recursive: true, force: true });
    });
    const tool = (name: string, script: string) =>
      writeFile(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
    await tool("git", "echo git version 2.53.0");
    await tool(
      "docker",
      'case $1 in version) echo 29.0.1;; *) echo "2.20.3";; esac',
    );
    vi.stubEnv("PATH", bin);
    vi.stubEnv("npm_config_user_agent", "npm/11.0.0");
    const checks = await checkPrerequisites();
    expect(
      Object.fromEntries(
        checks.map(({ name, status, detail }) => [
          name,
          `${status}: ${detail}`,
        ]),
      ),
    ).toMatchObject({
      pnpm: expect.stringMatching(
        /^fail: Not found; the checkout pins/,
      ) as string,
      Git: "ok: 2.53.0",
      Docker: "ok: Engine 29.0.1",
      "Docker Compose": "fail: 2.20.3 is too old.",
    });
  });
});

describe("version parsing", () => {
  it("reads versions from tool output", () => {
    expect(versionIn("git version 2.53.0")).toBe("2.53.0");
    expect(versionIn("v2.39.2-desktop.1")).toBe("2.39.2");
    expect(versionIn("failed")).toBeUndefined();
  });

  it("reads the pinned versions without pnpm's hash", async () => {
    const version = expect.stringMatching(/^\d+\.\d+\.\d+$/) as string;
    expect(await pinnedVersions()).toEqual({ node: version, pnpm: version });
  });

  it("refuses Docker Engine before 28 on Linux only", () => {
    expect(exposesLoopbackPorts("27.5.1", "linux")).toBe(true);
    expect(exposesLoopbackPorts("28.0.0", "linux")).toBe(false);
    expect(exposesLoopbackPorts("27.5.1", "darwin")).toBe(false);
  });

  it("compares the major version first, then the minor", () => {
    expect(olderThan("24.0.9", 25)).toBe(true);
    expect(olderThan("25.0.0", 25)).toBe(false);
    expect(olderThan("2.9.0", 2, 24)).toBe(true);
    expect(olderThan("2.24.0", 2, 24)).toBe(false);
    expect(olderThan("5.0.1", 2, 24)).toBe(false);
  });

  it("reads pnpm's version from the user agent it gives scripts", () => {
    expect(
      pnpmFromUserAgent("pnpm/10.34.9 npm/? node/v24.24.0 darwin arm64"),
    ).toBe("10.34.9");
    expect(pnpmFromUserAgent("npm/11.0.0 node/v24.24.0")).toBeUndefined();
    expect(pnpmFromUserAgent(undefined)).toBeUndefined();
  });
});
