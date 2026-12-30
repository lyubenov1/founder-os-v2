/**
 * Harness for tests that kill a real launcher while one of its Docker requests or its migration is
 * outstanding. A `docker` shim holds that request, so the launcher's child
 * outlives it and reaches the daemon only when the test releases it.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, vi } from "vitest";

export const exec = promisify(execFile);
export const source = fileURLToPath(new URL("../../../", import.meta.url));
export let root: string;
export let shim: string;

export const docker = async (...args: string[]) =>
  (
    await exec("docker", args, {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    })
  ).stdout.trim();

const checkouts: string[] = [];

/** Points the helpers at another checkout; cleanup covers each one. */
export function enter(checkout: string) {
  root = checkout;
}

export async function id() {
  // The directory also holds journals; only the receipt is JSON by name.
  const file = (await readdir(join(root, ".founderos", "runtime"))).find(
    (name) => name.endsWith(".json"),
  );
  const receipt = await readFile(
    join(root, ".founderos", "runtime", file!),
    "utf8",
  );
  const { id } = JSON.parse(receipt) as { id: string };
  // Cleanup removes by this ID, so never accept an empty or partial one.
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
    throw new Error("No receipt ID.");
  return id;
}

const lines = (output: string) => output.split("\n").filter(Boolean);

/** Records an object this test created itself, by the identity it was given. */
export async function created(type: "network" | "container", id: string) {
  await writeFile(join(shim, "made"), `${type} ${id}\n`, { flag: "a" });
}

/**
 * Removes only objects whose identity the shim saw a create of this test
 * return. Anything else named for one of the receipts is left and reported.
 */
export async function remove(...receipts: string[]) {
  const log = join(shim, "made");
  const made = new Set(
    existsSync(log) ? lines(await readFile(log, "utf8")) : [],
  );
  for (const id of lines(await docker("ps", "-aq", "--no-trunc")))
    if (made.has(`container ${id}`)) await docker("rm", "-f", id);
  for (const id of lines(await docker("network", "ls", "-q", "--no-trunc")))
    if (made.has(`network ${id}`)) await docker("network", "rm", id);
  // A volume has no ID: the marker of its own create identifies it, with its
  // name and creation time.
  for (const entry of made) {
    const [type, name, at, marker] = entry.split(" ");
    if (type !== "volume") continue;
    const now = await docker(
      "volume",
      "ls",
      "-q",
      "--filter",
      `name=^${name}$`,
    );
    if (
      now &&
      (await docker(
        "volume",
        "inspect",
        "--format",
        '{{.CreatedAt}} {{index .Labels "com.founderos.receipt"}}',
        now,
      )) === `${at} ${marker}`
    )
      await docker("volume", "rm", now);
  }
  const left: string[] = [];
  for (const receipt of receipts) {
    const named = ["--filter", `name=founderos-local-${receipt}-`];
    left.push(
      ...lines(await docker("ps", "-a", "--format", "{{.Names}}", ...named)),
      ...lines(
        await docker("network", "ls", "--format", "{{.Name}}", ...named),
      ),
      ...lines(await docker("volume", "ls", "-q", ...named)),
    );
  }
  if (left.length)
    throw new Error(
      `Left in place, not seen created by this test: ${left.join(", ")}`,
    );
}

const launched: ChildProcess[] = [];

/** Starts a real launcher, in its own process group, with the shim on PATH. */
export function launch(
  command: string | string[],
  stdio: "ignore" | "pipe" = "ignore",
) {
  const launcher = spawn(
    process.execPath,
    typeof command === "string"
      ? ["scripts/local-runtime.ts", command]
      : command,
    {
      cwd: root,
      env: { ...process.env, PATH: `${shim}:${process.env.PATH}` },
      stdio,
      detached: true,
    },
  );
  launched.push(launcher);
  return launcher;
}

export async function cli(command: string) {
  const launcher = launch(command, "pipe");
  let stdout = "";
  let stderr = "";
  launcher.stdout!.setEncoding("utf8").on("data", (data) => (stdout += data));
  launcher.stderr!.setEncoding("utf8").on("data", (data) => (stderr += data));
  const [code] = (await once(launcher, "close")) as [number | null];
  if (code !== 0) throw new Error(`${command} failed: ${stderr}`);
  return { stdout, stderr };
}

export async function until(done: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (await done()) return;
    await delay(100);
  }
  throw new Error("Timed out.");
}

/**
 * Runs a command and SIGKILLs it while `request` is held: the launcher alone,
 * or with `group` its Docker child too, so that the request never arrives.
 * Another signal goes to the launcher, which has to end by itself.
 */
export async function killDuring(
  command: string | string[],
  request: string,
  when: "before" | "after" = "before",
  group = false,
  signal: NodeJS.Signals = "SIGKILL",
) {
  for (const file of ["held", "release", "late", "after", "pid"])
    await rm(join(shim, file), { force: true });
  if (when === "after") await writeFile(join(shim, "after"), "");
  await writeFile(join(shim, "hold"), request);
  const launcher = launch(command);
  const exited = new Promise((resolve) => launcher.once("exit", resolve));
  await until(
    () => existsSync(join(shim, "held")) || launcher.exitCode !== null,
  );
  expect(existsSync(join(shim, "held"))).toBe(true);
  if (group) process.kill(-launcher.pid!, signal);
  else launcher.kill(signal);
  await exited;
  return launcher.exitCode;
}

export const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Releases a held request and waits until its process has finished with it. */
export async function releaseShim() {
  await writeFile(join(shim, "release"), "");
  if (!existsSync(join(shim, "pid"))) return;
  const pid = Number(await readFile(join(shim, "pid"), "utf8"));
  await until(() => !alive(pid));
}

/**
 * Ends every launcher, lets a held request finish, then waits for everything a
 * launcher started to finish its own request. No process group is signalled: a
 * number may have been reused. A group that does not drain fails the cleanup.
 */
export async function stopLaunchers() {
  for (const launcher of launched) {
    if (launcher.exitCode === null && launcher.signalCode === null) {
      const exited = once(launcher, "exit");
      launcher.kill("SIGKILL");
      await exited;
    }
  }
  await releaseShim();
  for (const { pid } of launched.splice(0))
    if (pid) await until(() => !alive(-pid));
}

/** Sends the request whose reply was lost, as a late daemon would apply it. */
export async function replay() {
  const read = async (file: string) =>
    (await readFile(join(shim, file), "utf8")).trim().split("\n");
  await exec(join(shim, "docker"), await read("args"), {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...Object.fromEntries(
        (await read("env")).map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)];
        }),
      ),
    },
  });
}

/** While the dead launcher's child lives, both lifecycle commands refuse. */
export async function refused() {
  const before = await containers();
  for (const command of ["db:down", "db:up"]) {
    await expect(cli(command)).rejects.toThrow(/operation is active/);
  }
  expect(await containers()).toEqual(before);
}

/** Releases the orphaned request and waits until Docker has accepted it. */
export async function deliver() {
  await writeFile(join(shim, "release"), "");
  await until(() => existsSync(join(shim, "late")));
  expect((await readFile(join(shim, "late"), "utf8")).trim()).toBe("0");
}

/** The orphan exits shortly after its request, releasing the lock. */
export async function settled(command: string) {
  await until(() =>
    cli(command).then(
      () => true,
      (error: Error) => {
        if (!/operation is active/.test(error.message)) throw error;
        return false;
      },
    ),
  );
}

export async function containers() {
  const output = await docker(
    "ps",
    "-a",
    "--no-trunc",
    "--filter",
    `name=founderos-local-${await id()}-dev`,
    "--format",
    "{{.ID}} {{.State}}",
  );
  return output ? output.split("\n").map((line) => line.split(" ")) : [];
}

export const running = async () =>
  (await containers()).filter(([, state]) => state === "running");

export async function sql(statement: string) {
  const [[container]] = (await running()) as [[string]];
  return docker(
    "exec",
    container,
    "psql",
    "-U",
    "founderos",
    "-d",
    "founderos",
    "-Atc",
    statement,
  );
}

/**
 * Creates a volume under an explicit marker and records it for cleanup.
 * Returns its creation time. The name must be free.
 */
export async function createdVolume(name: string, marker: string) {
  await docker(
    "volume",
    "create",
    "--label",
    `com.founderos.receipt=${marker}`,
    name,
  );
  const found = await docker(
    "volume",
    "inspect",
    "--format",
    '{{.CreatedAt}} {{index .Labels "com.founderos.receipt"}}',
    name,
  );
  const [at, made] = found.split(" ");
  expect(made).toBe(marker);
  await writeFile(join(shim, "made"), `volume ${name} ${at} ${marker}\n`, {
    flag: "a",
  });
  return at!;
}

export async function network() {
  return `founderos-local-${await id()}-dev_default`;
}

export async function withData() {
  await cli("db:up");
  await sql("CREATE TABLE kept (n int); INSERT INTO kept VALUES (1)");
  const [[container]] = (await containers()) as [[string]];
  return container;
}

export async function recoveredFrom(old: string) {
  await cli("db:up");
  expect((await containers()).map(([, state]) => state)).toEqual(["running"]);
  expect((await containers())[0]![0]).not.toBe(old);
  expect(await sql("SELECT n FROM kept")).toBe("1");
  await cli("db:down");
}

/** Same digest under another reference, as far as ownership can tell a new pin. */
export async function changePin() {
  const file = join(root, "docker-compose.yml");
  const compose = await readFile(file, "utf8");
  const changed = compose.replace(/(pgvector\/pgvector):[\w.-]+@/, "$1@");
  expect(changed).not.toBe(compose);
  await writeFile(file, changed);
}

/** A disposable checkout with the database commands, on the current shim. */
export async function addCheckout() {
  root = await mkdtemp(join(tmpdir(), "founderos-interrupted-"));
  checkouts.push(root);
  for (const file of [
    "package.json",
    "docker-compose.yml",
    "docker-compose.runtime.yml",
    "scripts/local-runtime.ts",
    "packages/database/src/runtime.ts",
  ]) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await cp(join(source, file), join(root, file));
  }
  for (const path of ["dist", "migrations", "node_modules", "package.json"]) {
    await symlink(
      join(source, "packages/database", path),
      join(root, "packages/database", path),
    );
  }
  return root;
}

/** Apps and packages as built; their relative workspace links stay inside. */
export async function copyBuild() {
  for (const path of ["apps", "packages"]) {
    await rm(join(root, path), { recursive: true, force: true });
    await cp(join(source, path), join(root, path), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (file) =>
        !/^(\.env.*|\.founderos|cache|test)$/.test(basename(file)) ||
        file.includes("node_modules"),
    });
  }
  await symlink(join(source, "node_modules"), join(root, "node_modules"));
  await cp(join(source, ".node-version"), join(root, ".node-version"));
}

/** Runs the built ops command, with the shim on PATH. */
export const ops = (...args: string[]) =>
  exec(process.execPath, ["apps/ops/dist/cli.js", ...args], {
    cwd: root,
    env: { ...process.env, PATH: `${shim}:${process.env.PATH}` },
  });

export function useCheckout() {
  beforeEach(async () => {
    shim = await mkdtemp(join(tmpdir(), "founderos-docker-shim-"));
    await addCheckout();
    const docker = (
      await exec("sh", ["-c", "command -v docker"])
    ).stdout.trim();
    await writeFile(
      join(shim, "docker"),
      `#!/bin/sh
dir=$(dirname "$0")
# Runs Docker. A successful create logs the identity of what it made, for
# cleanup: only when the object carries the label this request asked for.
run() {
  # Another daemon answers, as after switching Docker contexts.
  case " $* " in *" info "*)
    if [ -f "$dir/daemon" ]; then cat "$dir/daemon"; return; fi;;
  esac
  case " $* " in
    *" network create "*)
      made=$(${docker} "$@") || return
      echo "network $made" >> "$dir/made"
      echo "$made";;
    *" volume create "*)
      ${docker} "$@" || return
      wanted=
      for last; do
        case $last in com.founderos.receipt=*) wanted=\${last#*=};; esac
      done
      found=$(${docker} volume inspect --format '{{index .Labels "com.founderos.receipt"}}|{{.CreatedAt}}' "$last")
      if [ -n "$wanted" ] && [ "\${found%|*}" = "$wanted" ]; then
        echo "volume $last \${found#*|} $wanted" >> "$dir/made"
      fi;;
    *" create --no-recreate "*)
      ${docker} "$@" || return
      previous=
      for last; do
        if [ "$previous" = --project-name ]; then project=$last; fi
        previous=$last
      done
      found=$(${docker} container inspect --format '{{index .Config.Labels "com.founderos.receipt"}}|{{.Id}}' "$project-$last-1")
      if [ "\${found%|*}" = "$FOUNDEROS_RUNTIME_RECEIPT" ]; then
        echo "container \${found#*|}" >> "$dir/made"
      fi;;
    *) ${docker} "$@";;
  esac
}
if [ -f "$dir/slow" ]; then
  case " $* " in *" $(cat "$dir/slow") "*)
    rm "$dir/slow"; : > "$dir/slowed"; sleep 3;;
  esac
fi
if [ -f "$dir/intrude" ]; then
  # Someone else creates under the same name just before this request.
  case " $* " in *" $(cat "$dir/intrude") "*)
    rm "$dir/intrude"
    for last; do :; done
    case " $* " in
      *" volume create "*) run volume create --label "com.founderos.receipt=intruder-$$" "$last" >/dev/null;;
      *) (FOUNDEROS_RUNTIME_RECEIPT=intruder-$$; export FOUNDEROS_RUNTIME_RECEIPT; run "$@") >/dev/null 2>&1;;
    esac;;
  esac
fi
if [ -f "$dir/unpulled" ]; then
  # A pruned image: absent until pulled. The real one stays for other tests.
  case " $* " in
    *" image inspect "*) exit 1;;
    *" image pull "*) if [ -f "$dir/offline" ]; then exit 1; fi; rm "$dir/unpulled"; exit 0;;
  esac
fi
if [ -f "$dir/unknown" ]; then
  # The request is sent later by the test. The client dies, or exits nonzero.
  case " $* " in *" $(cat "$dir/unknown") "*)
    rm "$dir/unknown"; printf '%s\\n' "$@" > "$dir/args"; env | grep '^FOUNDEROS_' > "$dir/env"
    if [ -f "$dir/exit" ]; then exit 1; fi
    kill -9 $$;;
  esac
fi
if [ -f "$dir/fail" ]; then
  case " $* " in *" $(cat "$dir/fail") "*)
    if [ -f "$dir/after" ]; then run "$@" >/dev/null 2>&1; fi
    exit 1;;
  esac
fi
if [ -f "$dir/unpublished" ]; then
  # Docker reports another published port than one it can have chosen.
  case " $* " in *" container inspect "*)
    run "$@" | sed -E 's/"HostPort": "[0-9]{4,5}"/"HostPort": "1"/'; exit;;
  esac
fi
if [ -f "$dir/swap" ]; then
  # A restore replaces the new network with a copy before the runtime reads it.
  case " $* " in *" $(cat "$dir/swap") "*)
    rm "$dir/swap"
    first=$(run "$@") || exit
    ${docker} network rm "$first" >/dev/null
    run "$@" >/dev/null
    echo "$first"; exit 0;;
  esac
fi
if [ -f "$dir/hold" ]; then
  case " $* " in *" $(cat "$dir/hold") "*)
    rm "$dir/hold"
    echo $$ > "$dir/pid"
    if [ -f "$dir/after" ]; then run "$@" >/dev/null 2>&1; fi
    : > "$dir/held"
    tries=0
    while [ ! -f "$dir/release" ] && [ $tries -lt 1200 ]; do sleep 0.1; tries=$((tries+1)); done
    if [ ! -f "$dir/after" ]; then run "$@" >/dev/null 2>&1; echo $? > "$dir/late.tmp"; mv "$dir/late.tmp" "$dir/late"; fi
    exit 1;;
  esac
fi
run "$@"
`,
    );
    await chmod(join(shim, "docker"), 0o755);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // Nothing may still be creating when the objects are listed.
    await stopLaunchers();
    const own: string[] = [];
    for (const checkout of checkouts) {
      enter(checkout);
      const state = join(root, ".founderos", "runtime");
      // A test may fail before its checkout has a receipt.
      if (
        existsSync(state) &&
        (await readdir(state)).some((name) => name.endsWith(".json"))
      )
        own.push(await id());
    }
    await remove(...own);
    for (const checkout of checkouts.splice(0))
      await rm(checkout, { recursive: true, force: true });
    await rm(shim, { recursive: true, force: true });
  });
}
