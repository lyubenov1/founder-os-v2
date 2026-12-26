import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  initializeAppServer,
  loadCodexProcessConfig,
  openAppServer,
} from "../src/codex/process.js";

const executable = fileURLToPath(
  new URL(
    "../../../tests/fixtures/providers/codex/fake-app-server.mjs",
    import.meta.url,
  ),
);
let home: string | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (home) await rm(home, { recursive: true, force: true });
});

async function open(mode: Record<string, unknown>) {
  home = await mkdtemp(join(tmpdir(), "founderos-process-"));
  await writeFile(join(home, "fake-mode.json"), JSON.stringify(mode));
  const server = openAppServer(
    { executable, codexHome: home, home },
    new AbortController().signal,
  );
  await initializeAppServer(server.rpc, home);
  const read = (name: string) => readFile(join(home!, name), "utf8");
  return { ...server, read };
}

it("passes only the listed environment to the child", async () => {
  vi.stubEnv("OWNER_SECRET", "private");
  const { close, read } = await open({ mode: "hang", logEnvironment: true });
  close();
  const names = /^environment (.*)$/m
    .exec(await read("fake-methods.log"))![1]!
    .split(",")
    // Added by macOS itself.
    .filter((name) => name !== "__CF_USER_TEXT_ENCODING");
  expect(names).toEqual(["CODEX_HOME", "HOME", "LANG", "PATH"]);
});

it("ends a child that ignores a closed input, first with SIGTERM, then SIGKILL", async () => {
  const { close, read } = await open({ mode: "stop-hang" });
  const pid = Number(await read("fake.pid"));
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  try {
    close();
    await vi.waitFor(async () =>
      expect(await read("fake-methods.log")).toContain("SIGTERM"),
    );
    expect(alive()).toBe(true);
    await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 4_000 });
  } finally {
    if (alive()) process.kill(pid, "SIGKILL");
  }
});

it("refuses the default Codex home, also under another spelling", async (context) => {
  home = await mkdtemp(join(tmpdir(), "founderos-process-"));
  vi.stubEnv("HOME", home);
  expect(homedir()).toBe(home);
  for (const name of [".codex/inner", "dedicated", "process"])
    await mkdir(join(home, name), { recursive: true });
  const load = (codexHome: string) =>
    loadCodexProcessConfig({
      FOUNDEROS_CODEX_BIN: executable,
      FOUNDEROS_CODEX_HOME: join(home!, codexHome),
      FOUNDEROS_CODEX_ISOLATED_HOME: join(home!, "process"),
      FOUNDEROS_CODEX_BILLING_MODE: "plan",
    });
  expect(load("dedicated")).not.toBeNull();
  const refusal = /dedicated home outside the default/;
  for (const name of [".codex", ".codex/inner", "."])
    expect(() => load(name), name).toThrow(refusal);
  // Only a disk that ignores case has the folder under this name.
  if (!existsSync(join(home, ".CODEX"))) return context.skip();
  for (const name of [".CODEX", ".Codex/INNER"])
    expect(() => load(name), name).toThrow(refusal);
});

it("refuses a ChatGPT plan folder inside the checkout", async () => {
  home = await mkdtemp(join(tmpdir(), "founderos-process-"));
  const checkout = fileURLToPath(new URL("../../../", import.meta.url));
  const load = (planDir: string) =>
    loadCodexProcessConfig({
      FOUNDEROS_CODEX_BIN: executable,
      FOUNDEROS_CODEX_HOME: home!,
      FOUNDEROS_CODEX_ISOLATED_HOME: home!,
      FOUNDEROS_CODEX_BILLING_MODE: "plan",
      FOUNDEROS_CHATGPT_PLAN_DIR: planDir,
    });
  expect(load(join(home, "plan"))?.planDir).toBe(join(home, "plan"));
  expect(() => load(join(checkout, "plan"))).toThrow(/outside the source tree/);
});
