import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  assertLocalWorkspace,
  cleanLocalEnv,
  localProcessEnv,
  openRuntime,
  readLocalSettings,
} from "../src/runtime.js";

it("scrubs all inherited resource selectors while retaining product settings", () => {
  expect(
    cleanLocalEnv({
      DOCKER_CONTEXT: "foreign",
      DOCKER_HOST: "tcp://example.invalid:2375",
      COMPOSE_PROJECT_NAME: "foreign",
      COMPOSE_FILE: "foreign.yml",
      FOUNDEROS_DB_PORT: "1",
      FOUNDEROS_TEST_DB_PORT: "1",
      PGHOST: "foreign",
      FOUNDEROS_DB_PASSWORD: "foreign",
      FOUNDEROS_WEB_PORT: "1",
      DATABASE_URL: "foreign",
      FOUNDEROS_WORKSPACE_DIR: "/foreign",
      FOUNDEROS_FIXTURE_PROVIDER: "1",
    }),
  ).toEqual({ FOUNDEROS_FIXTURE_PROVIDER: "1" });
});

it("loads app defaults from .env without overriding the shell or accepting resource selectors", async () => {
  const root = await mkdtemp(join(tmpdir(), "founderos-runtime-env-"));
  try {
    await writeFile(
      join(root, ".env"),
      [
        "FOUNDEROS_FIXTURE_PROVIDER=from-file",
        "FOUNDEROS_CHAT_LIVE_PROVIDERS=from-file",
        "FOUNDEROS_DB_PORT=1",
      ].join("\n"),
    );
    expect(
      await localProcessEnv(root, {
        FOUNDEROS_FIXTURE_PROVIDER: "from-shell",
        FOUNDEROS_WEB_PORT: "1",
      }),
    ).toEqual({
      FOUNDEROS_FIXTURE_PROVIDER: "from-shell",
      FOUNDEROS_CHAT_LIVE_PROVIDERS: "from-file",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("missing read-only state stays missing; symlinked state and settings are refused", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "founderos-runtime-")),
  );
  try {
    expect(await openRuntime({ root })).toBeUndefined();
    expect(await readLocalSettings(root)).toBeUndefined();
    expect(await readdir(root)).toEqual([]);
    await mkdir(join(root, "foreign"));
    await writeFile(
      join(root, "foreign", "settings"),
      "FOUNDEROS_WORKSPACE_DIR=/foreign\n",
    );
    await symlink(join(root, "foreign"), join(root, ".founderos"));
    await symlink(join(root, "foreign", "settings"), join(root, ".env"));
    await expect(openRuntime({ root, create: true })).rejects.toThrow(
      /private directory/,
    );
    await expect(readLocalSettings(root)).rejects.toThrow();
    expect(await readdir(join(root, "foreign"))).toEqual(["settings"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses a workspace reached through a symlink, including a missing leaf", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "founderos-runtime-")),
  );
  try {
    await mkdir(join(root, "foreign"));
    await symlink(join(root, "foreign"), join(root, "link"));
    await expect(
      assertLocalWorkspace(join(root, "link", "new")),
    ).rejects.toThrow(/symlink/);
    expect(await assertLocalWorkspace(join(root, "new"))).toBe(
      join(root, "new"),
    );
    expect(await readdir(join(root, "foreign"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
