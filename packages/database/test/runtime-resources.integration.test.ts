/** Removed, replaced or outdated resources, and disposable fixtures. */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { requireRuntime } from "../src/runtime.js";
import {
  root,
  shim,
  docker,
  id,
  remove,
  created,
  createdVolume,
  cli,
  killDuring,
  containers,
  network,
  withData,
  recoveredFrom,
  changePin,
  useCheckout,
} from "./runtime-interrupted.support.js";

useCheckout();

it.each(["container", "network", "container and network"])(
  "recreates a removed %s on the same volume",
  async (removed) => {
    const old = await withData();
    await cli("db:down");
    if (removed.includes("container")) await docker("rm", old);
    if (removed.includes("network"))
      await docker("network", "rm", await network());
    await cli("db:down");
    await recoveredFrom(old);
  },
  180_000,
);

it("fetches a pruned image again before recreating the container", async () => {
  const old = await withData();
  await cli("db:down");
  await docker("rm", old);
  await writeFile(join(shim, "unpulled"), "");
  await writeFile(join(shim, "offline"), "");
  await expect(cli("db:up")).rejects.toThrow(
    /Could not download the database image/,
  );
  expect(await containers()).toEqual([]);
  await rm(join(shim, "offline"));
  const { stdout } = await cli("db:up");
  expect(stdout).toContain("Downloading the database image");
  expect(existsSync(join(shim, "unpulled"))).toBe(false);
  await recoveredFrom(old);
}, 180_000);

it("recovers when the network is removed during a volume create", async () => {
  await killDuring("db:up", "volume create", "after", true);
  await docker("network", "rm", await network());
  await cli("db:up");
  expect((await containers()).map(([, state]) => state)).toEqual(["running"]);
  await cli("db:down");
}, 180_000);

it("refuses, and creates nothing, when the recorded volume is gone", async () => {
  const old = await withData();
  await cli("db:down");
  await docker("rm", old);
  const volume = `founderos-local-${await id()}-dev_db-data`;
  await docker("volume", "rm", volume);
  for (const command of ["db:up", "db:down"])
    await expect(cli(command)).rejects.toThrow(
      new RegExp(`recorded data volume ${volume} is missing`),
    );
  expect(await containers()).toEqual([]);
}, 180_000);

it.each(["running", "stopped", "interrupted stop"])(
  "replaces the container after an image change (%s)",
  async (state) => {
    const old = await withData();
    if (state === "stopped") await cli("db:down");
    await changePin();
    if (state === "interrupted stop") {
      await killDuring("db:down", "stop", "before", true);
      await cli("db:down");
    }
    await recoveredFrom(old);
    await cli("db:up");
    await cli("db:down");
  },
  180_000,
);

/** A disposable fixture on this checkout, with the shim on its PATH. */
async function makeFixture() {
  const fixture = await mkdtemp(join(tmpdir(), "founderos-fixture-"));
  // The runtime captures PATH when opened; the shim fails only while told to.
  vi.stubEnv("PATH", `${shim}:${process.env.PATH}`);
  const runtime = await requireRuntime({ root, fixture, create: true });
  vi.unstubAllEnvs();
  const state = join(fixture, ".founderos", "runtime");
  const [file] = await readdir(state);
  const { id: receipt } = JSON.parse(
    await readFile(join(state, file!), "utf8"),
  ) as { id: string };
  expect(receipt).toMatch(/^[0-9a-f-]{36}$/);
  const own = `name=founderos-local-${receipt}-`;
  return {
    runtime,
    start: () => runtime.exclusive("test", () => runtime.start("test")),
    files: () => readdir(state),
    file: file!,
    left: async () =>
      (await docker("ps", "-aq", "--filter", own)) +
      (await docker("network", "ls", "-q", "--filter", own)),
    async dispose() {
      await remove(receipt);
      await rm(fixture, { recursive: true, force: true });
    },
  };
}

it("leaves nothing of a fixture whose start failed", async () => {
  const fixture = await makeFixture();
  try {
    await writeFile(join(shim, "fail"), "start");
    await expect(fixture.start()).rejects.toThrow(/Docker start failed/);
    await rm(join(shim, "fail"));
    expect(await fixture.left()).not.toBe("");
    await fixture.runtime.stop("test");
    expect(await fixture.left()).toBe("");
    expect(await fixture.files()).toEqual([fixture.file]);
  } finally {
    await fixture.dispose();
  }
}, 180_000);

it("refuses a wrong published port and says what Docker reported", async () => {
  const fixture = await makeFixture();
  try {
    await writeFile(join(shim, "unpublished"), "");
    await expect(fixture.start()).rejects.toThrow(
      'It reported {"5432/tcp":[{"HostIp":"127.0.0.1","HostPort":"1"}]} for a container that is running.',
    );
    await rm(join(shim, "unpublished"));
    await fixture.runtime.stop("test");
  } finally {
    await fixture.dispose();
  }
}, 180_000);

it.each([
  ["network create", "after"],
  ["network create", "before"],
  ["create --no-recreate", "before"],
  ["create --no-recreate", "after"],
])(
  "keeps a fixture's receipt when '%s' failed (%s Docker ran it)",
  async (request, when) => {
    const fixture = await makeFixture();
    try {
      await writeFile(join(shim, "fail"), request);
      if (when === "after") await writeFile(join(shim, "after"), "");
      await expect(fixture.start()).rejects.toThrow(/Docker \w+ failed/);
      await rm(join(shim, "fail"));
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(fixture.runtime.stop("test")).rejects.toThrow(
          /outcome is unknown/,
        );
        expect(await fixture.files()).toHaveLength(2);
      }
    } finally {
      await fixture.dispose();
    }
  },
  180_000,
);

it("leaves a label-preserving copy alone and works under a fresh name", async () => {
  const old = await withData();
  await cli("db:down");
  const name = await network();
  const labels = JSON.parse(
    await docker("network", "inspect", "--format", "{{json .Labels}}", name),
  ) as Record<string, string>;
  await docker("rm", old);
  await docker("network", "rm", name);
  await killDuring("db:up", "network create", "before", true);
  const replacement = await docker(
    "network",
    "create",
    "--driver",
    "bridge",
    "--opt",
    "com.docker.network.bridge.enable_icc=false",
    ...Object.entries(labels).flatMap(([key, value]) => [
      "--label",
      `${key}=${value}`,
    ]),
    name,
  );
  await created("network", replacement);
  const inspect = () =>
    docker(
      "network",
      "inspect",
      "--format",
      "{{.Id}} {{len .Containers}}",
      name,
    );
  const copy = await inspect();
  await recoveredFrom(old);
  expect(await inspect()).toBe(copy);
}, 180_000);

/** The dev journal, to read and to rewrite. */
async function devJournal() {
  const file = join(
    root,
    ".founderos",
    "runtime",
    `${await id()}.dev.resources`,
  );
  const state = JSON.parse(await readFile(file, "utf8")) as {
    volume: string;
    volumeMarker?: string;
  };
  return {
    state,
    write: (next: object) => writeFile(file, JSON.stringify(next)),
  };
}

const volumeName = async () => `founderos-local-${await id()}-dev_db-data`;
it("refuses a same-time replacement of a marked volume", async () => {
  const old = await withData();
  await cli("db:down");
  await docker("rm", old);
  const { state, write } = await devJournal();
  await docker("volume", "rm", await volumeName());
  // Even a marker of this receipt's shape is not the recorded one.
  const marker = state.volumeMarker!.replace(/[^/]+$/, randomUUID());
  // Docker shows whole seconds: make the recorded time the replacement's.
  await write({
    ...state,
    volume: await createdVolume(await volumeName(), marker),
  });
  await expect(cli("db:up")).rejects.toThrow(
    /data volume .* is not the recorded one/,
  );
  expect(await containers()).toEqual([]);
}, 180_000);

it("refuses a journal without the volume's marker and changes nothing", async () => {
  await withData();
  const { state, write } = await devJournal();
  const incomplete = { ...state };
  delete incomplete.volumeMarker;
  await write(incomplete);
  const before = await containers();
  for (const command of ["db:up", "db:down", "db:migrate", "worker:health"])
    await expect(cli(command)).rejects.toThrow(
      /journal of the dev database is invalid/,
    );
  expect((await devJournal()).state).toEqual(incomplete);
  expect(await containers()).toEqual(before);
  // Let cleanup, and nothing else, see this test's database again.
  await write(state);
  await cli("db:down");
}, 180_000);
