import { execFile } from "node:child_process";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { requireRuntime } from "../src/runtime.js";
import { createTestDatabase } from "../src/testing.js";

const exec = promisify(execFile);
const docker = (...args: string[]) =>
  exec("docker", args, {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });

it("serializes fixture lifecycle, refuses network residue, and verifies Docker's automatic loopback binding", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "founderos-runtime-fixture-"));
  const copied = await mkdtemp(join(tmpdir(), "founderos-runtime-copied-"));
  const runtime = await requireRuntime({ fixture, create: true });
  try {
    const state = join(fixture, ".founderos", "runtime");
    const [file] = await readdir(state);
    const { id, port, password } = JSON.parse(
      await readFile(join(state, file!), "utf8"),
    ) as {
      id: string;
      port: { test: number };
      password: { test: string; dev: string };
    };
    const checkout = await (await requireRuntime()).connection("test");
    expect(password.test !== password.dev).toBe(true);
    expect(password.test !== checkout.password).toBe(true);
    await cp(join(fixture, ".founderos"), join(copied, ".founderos"), {
      recursive: true,
    });
    await expect(requireRuntime({ fixture: copied })).rejects.toThrow(
      /different checkout/,
    );
    const network = `founderos-local-${id}-test_default`;
    const foreign = (await docker("network", "create", network)).stdout.trim();
    try {
      await expect(
        runtime.exclusive("test", () => runtime.start("test")),
      ).rejects.toThrow(/foreign/);
      await expect(runtime.stop("test")).rejects.toThrow(/foreign/);
      await docker("network", "inspect", network);
    } finally {
      await docker("network", "rm", foreign);
    }
    expect(port.test).toBe(0);
    await runtime.exclusive("test", async () => {
      await expect(runtime.stop("test")).rejects.toThrow(
        /another runtime operation/i,
      );
      await runtime.start("test");
    });
    // A test database alone is no installation.
    expect(await runtime.recorded("test")).toBe(true);
    expect(await runtime.recorded("dev")).toBe(false);
    const initial = await runtime.connection("test");
    expect(initial.host).toBe("127.0.0.1");
    expect(initial.port).toBeGreaterThan(1023);
    expect(initial.port).not.toBe(checkout.port);
    await runtime.exclusive("test", () => runtime.start("test"));
    expect(await runtime.connection("test")).toEqual(initial);

    const journal = join(state, `${id}.test.resources`);
    const read = async () =>
      JSON.parse(await readFile(journal, "utf8")) as Record<string, string>;
    const write = async (changes: object) =>
      writeFile(journal, JSON.stringify({ ...(await read()), ...changes }));
    const { container } = await read();

    // A container recreated with copied labels is not the recorded one.
    await write({ container: "0".repeat(64) });
    await expect(runtime.stop("test")).rejects.toThrow(/not the recorded one/);
    await expect(runtime.connection("test")).rejects.toThrow(
      /not the recorded one/,
    );
    await write({ container });
    // It is attached to its own network and nothing else.
    const attached = await docker(
      "container",
      "inspect",
      "--format",
      "{{range .NetworkSettings.Networks}}{{.NetworkID}} {{end}}",
      container!,
    );
    expect(attached.stdout.trim()).toBe((await read()).network);

    // Every attachment is verified, not only the configured network mode.
    const extra = `founderos-test-extra-${id}`;
    const extraId = (await docker("network", "create", extra)).stdout.trim();
    try {
      await docker("network", "connect", extra, container!);
      await expect(runtime.connection("test")).rejects.toThrow(
        /not attached to its own network only/,
      );
      await docker("network", "disconnect", extra, container!);
    } finally {
      await docker("network", "rm", extraId);
    }
    await runtime.connection("test");
  } finally {
    await runtime.stop("test");
    await rm(fixture, { recursive: true, force: true });
    await rm(copied, { recursive: true, force: true });
  }
});

it("admin create and drop use the owned test instance even with inherited foreign settings", async () => {
  const owned = await (await requireRuntime()).connection("test");
  vi.stubEnv("FOUNDEROS_TEST_DB_PORT", "1");
  vi.stubEnv("FOUNDEROS_DB_PASSWORD", "unrelated-synthetic-password");
  vi.stubEnv("DOCKER_CONTEXT", "unrelated-synthetic-context");
  try {
    const database = await createTestDatabase();
    try {
      expect(database.config).toMatchObject({
        host: owned.host,
        port: owned.port,
        password: owned.password,
      });
    } finally {
      await database.drop();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
