import { spawn, type SpawnOptions } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv, promisify } from "node:util";

export const checkoutRoot = fileURLToPath(
  new URL("../../../", import.meta.url),
);
const host = "127.0.0.1";
const receiptLabel = "com.founderos.receipt";
const projectLabel = "com.docker.compose.project";
const idPattern = /^[0-9a-f]{64}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const imagePattern = /^[\w./:-]+@sha256:[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const secret = /^[0-9a-f]{48}$/;
const validPort = (port: unknown): port is number =>
  typeof port === "number" &&
  Number.isInteger(port) &&
  port > 1023 &&
  port <= 65535;

type Kind = "dev" | "test";
type Receipt = {
  version: 1;
  scope: string;
  daemon: string;
  id: string;
  password: Record<Kind, string>;
  lock: Record<Kind, number>;
  port: Record<Kind, number>;
  web: number;
};
type Labels = Record<string, string>;
type Volume = { CreatedAt: string; Labels?: Labels };
type Bindings = Record<string, { HostIp: string; HostPort: string }[] | null>;
type Network = {
  Id: string;
  Labels: Labels;
  Containers?: Record<string, unknown>;
};
type Container = {
  Id: string;
  Image: string;
  Config: { Labels: Labels };
  State: {
    Running: boolean;
    Paused: boolean;
    Restarting: boolean;
    Health?: { Status: string };
  };
  Mounts: { Type: string; Name?: string; Destination: string; RW: boolean }[];
  HostConfig: { NetworkMode: string; PortBindings: Bindings; Tmpfs?: Labels };
  NetworkSettings: {
    Ports?: Bindings;
    Networks: Record<string, { NetworkID: string }>;
  };
};
const phases = [
  "network",
  "volume",
  "container",
  "idle",
  "starting",
  "stopping",
  "removing",
] as const;
type Resource = "network" | "volume" | "container";
type Journal = {
  phase: (typeof phases)[number];
  image: string;
  imageId: string;
  network?: string;
  volume?: string;
  /** The label the volume's own create carried. Recorded with `volume`. */
  volumeMarker?: string;
  container?: string;
  /** A create for this phase was sent and its success was not recorded. */
  creating?: boolean;
  /** Name suffix per resource, once an earlier name has been abandoned. */
  suffix?: Partial<Record<Resource, string>>;
  /**
   * Names of creates with an unknown outcome. Whatever exists or later appears
   * under them is never used, started or removed.
   */
  abandoned?: string[];
};

export class RuntimeError extends Error {
  override readonly name: string = "RuntimeError";
}

/**
 * Refuses a started database whose loopback port Docker does not report.
 * Docker was once seen to list the port of a healthy container without a
 * binding. Only that answer is looked at again, for a few seconds; a wrong or
 * missing port and a stopped container are refused at once.
 */
export async function requirePublishedPort(
  look: () => Promise<Pick<Container, "State" | "NetworkSettings"> | undefined>,
  portOf: (ports: Bindings | undefined) => number | undefined,
  limitMs = 5_000,
) {
  // Set after the first look, which alone can take long on a busy machine.
  let since: number | undefined;
  for (;;) {
    const container = await look();
    const ports = container?.NetworkSettings.Ports;
    const running = container?.State.Running ?? false;
    const waited = since === undefined ? 0 : Date.now() - since;
    const after = waited > 0 ? ` after ${(waited / 1000).toFixed(1)} s` : "";
    if (running && portOf(ports) !== undefined) {
      if (after) console.log(`Docker reported the database port only${after}.`);
      return;
    }
    const unbound = running && JSON.stringify(ports) === '{"5432/tcp":[]}';
    if (!unbound || waited >= limitMs)
      throw new RuntimeError(
        `Docker did not publish the owned database's loopback binding${after}. It reported ${JSON.stringify(ports)} for a container that is ${running ? "running" : "not running"}.`,
      );
    since ??= Date.now();
    await delay(250);
  }
}

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

async function text(path: string) {
  try {
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      if (!(await file.stat()).isFile())
        throw new RuntimeError("Runtime settings must be regular files.");
      return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

export async function readLocalSettings(root = checkoutRoot) {
  const contents = await text(join(root, ".env"));
  return contents === undefined ? undefined : parseEnv(contents);
}

export async function assertLocalWorkspace(path: string) {
  if (!isAbsolute(path))
    throw new RuntimeError("The local workspace must be an absolute path.");
  for (
    let current = resolve(path);
    current !== dirname(current);
    current = dirname(current)
  ) {
    const entry = await lstat(current).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return undefined;
    });
    if (entry && !entry.isDirectory())
      throw new RuntimeError(
        "The local workspace path contains a symlink or non-directory.",
      );
  }
  return path;
}

function bind(port: number) {
  const server = createServer((socket) => socket.destroy());
  return new Promise<typeof server>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, () => resolve(server));
  });
}

export async function freeLoopbackPort(
  excluded: ReadonlySet<number> = new Set(),
) {
  // listen(0) lends a port from the ephemeral client pool. Once released it
  // can be taken by an unrelated outbound connection before a service binds.
  // Sample below the normal Linux and macOS client ranges instead.
  for (let attempt = 0; attempt < 30; attempt++) {
    const port = randomInt(10_000, 30_000);
    if (excluded.has(port)) continue;
    const server = await bind(port).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE") throw error;
      return undefined;
    });
    if (!server) continue;
    await promisify(server.close.bind(server))();
    return port;
  }
  throw new RuntimeError("Could not allocate a free loopback port.");
}

/** Every command that starts or stops an instance reports these names. */
export function reportAbandoned(abandoned: string[] = []) {
  if (abandoned.length)
    console.warn(
      `Warning: abandoned after an unfinished create, never used: ${abandoned.join(", ")}. Docker may still create a late, unused object under these names.`,
    );
}

/** Ignore inherited connection settings. Only a verified receipt supplies them. */
export function cleanLocalEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !/^(?:DOCKER_|COMPOSE_|PG|FOUNDEROS_(?:DB_|TEST_DB_|WEB_PORT$|WORKSPACE_DIR$|RUNTIME_))/.test(
          key,
        ) && key !== "DATABASE_URL",
    ),
  );
}

/** Preserve app settings, but let neither .env nor the shell select resources. */
export async function localProcessEnv(root = checkoutRoot, env = process.env) {
  return cleanLocalEnv({ ...(await readLocalSettings(root)), ...env });
}

/**
 * Runs a child that shares the operation lock. A child that outlives a killed
 * launcher keeps the lock, so nothing else proceeds until it has exited.
 */
export function spawnLocked(
  lock: Server | undefined,
  command: string,
  args: string[],
  options: SpawnOptions & {
    stdio: ("ignore" | "inherit" | "pipe" | number)[];
  },
) {
  // Node has no public way to hand a listening socket to a child, only its
  // descriptor. The port stays bound while any process holds it open.
  const fd = (lock as unknown as { _handle: { fd: number } } | undefined)
    ?._handle.fd;
  const stdio = fd === undefined ? options.stdio : [...options.stdio, fd];
  return spawn(command, args, { ...options, stdio });
}

const unreachable =
  "Docker is not reachable. Start Docker, then run the command again.";

/** Whether nothing listens on the socket, as when the daemon has stopped. */
function refuses(path: string) {
  return new Promise<boolean>((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(false);
    });
    probe.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code === "ECONNREFUSED" || error.code === "ENOENT"),
    );
  });
}

async function dockerClient(root: string, held: () => Server | undefined) {
  // Use the locally configured Docker context, never a context or host inherited
  // from the caller. Pin Compose and subsequent inspection to its Unix socket.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  async function docker(
    args: string[],
    extra?: NodeJS.ProcessEnv,
    timeout = 75_000,
  ) {
    // stderr is ignored so that a child whose launcher was killed is not ended
    // by a broken progress pipe before Docker has answered it.
    const child = spawnLocked(held(), "docker", args, {
      cwd: root,
      env: { ...env, ...extra },
      stdio: ["ignore", "pipe", "ignore"],
      timeout,
    });
    let stdout = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    const code = await new Promise<number | null>((resolve) => {
      child.once("error", () => resolve(null));
      child.once("close", resolve);
    });
    if (code === 0 && !child.killed) return stdout.trim();
    // A failed client does not show that the daemon did not get the request.
    // Docker errors may include command arguments, configuration or paths.
    throw new RuntimeError(
      `Docker ${args[0] === "--host" ? args[2] : args[0]} failed. Check the local Docker daemon and runtime ownership.`,
    );
  }
  const endpoint = await docker([
    "context",
    "inspect",
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]);
  if (!endpoint.startsWith("unix:///"))
    throw new RuntimeError("FounderOS requires a local Docker Unix socket.");
  // A stopped Docker Desktop leaves its context but removes the socket.
  const info = await stat(endpoint.slice(7)).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (!info) throw new RuntimeError(unreachable);
  if (!info.isSocket())
    throw new RuntimeError("FounderOS requires a local Docker Unix socket.");
  const socket = `unix://${await realpath(endpoint.slice(7))}`;
  const run = (args: string[], extra?: NodeJS.ProcessEnv, timeout?: number) =>
    docker(["--host", socket, ...args], extra, timeout);
  // The first request to the daemon. Its client output is not shown, so only a
  // socket that refuses connections is reported as Docker not running.
  const daemon = await run(["info", "--format", "{{.ID}}"]).catch(
    async (error: unknown) => {
      if (!(error instanceof RuntimeError)) throw error;
      throw new RuntimeError(
        (await refuses(socket.slice(7)))
          ? unreachable
          : "Docker did not answer as expected. Check that Docker is running and that this account may use it.",
      );
    },
  );
  if (!/^[A-Za-z0-9:-]{12,100}$/.test(daemon))
    throw new RuntimeError("Could not identify the local Docker daemon.");
  return { run, daemon, socket };
}

/**
 * The recorded device number may differ: the system can assign another one at a
 * mount, so a restart can change it for the same folder. Path, inode and daemon
 * may not.
 */
function parseReceipt(
  value: string,
  scope: (device: string) => string,
  daemon: string,
  disposable: boolean,
): Receipt {
  let r: Receipt;
  try {
    r = JSON.parse(value) as Receipt;
    const device = String((JSON.parse(r.scope) as unknown[])[2]);
    if (
      r.version === 1 &&
      /^\d+$/.test(device) &&
      r.scope === scope(device) &&
      r.daemon === daemon &&
      uuid.test(r.id) &&
      secret.test(r.password.dev) &&
      secret.test(r.password.test) &&
      r.password.dev !== r.password.test &&
      [r.lock.dev, r.lock.test, r.port.dev, r.web].every(validPort) &&
      (disposable ? r.port.test === 0 : validPort(r.port.test)) &&
      new Set([r.lock.dev, r.lock.test, r.port.dev, r.port.test, r.web])
        .size === 5
    )
      return r;
  } catch {
    /* Missing or invalid fields are not an ownership proof. */
  }
  throw new RuntimeError(
    "Runtime receipt is invalid or belongs to a different checkout or daemon.",
  );
}

async function receiptPath(directory: string, create: boolean) {
  if (create) {
    await mkdir(directory, { mode: 0o700 }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
    await syncDirectory(dirname(directory));
  }
  const info = await lstat(directory).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (!info) return false;
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) {
    throw new RuntimeError(
      "Runtime state must be a private directory, not a file or link.",
    );
  }
  return true;
}

async function syncDirectory(path: string) {
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

/** A successful return means both contents and publication are durable. */
async function record(path: string, value: string, replace = false) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = await open(temporary, "wx", 0o600);
  try {
    try {
      await fd.writeFile(value);
      await fd.sync();
    } finally {
      await fd.close();
    }
    if (replace) {
      await rename(temporary, path);
    } else {
      await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
  } finally {
    await rm(temporary, { force: true });
  }
  await syncDirectory(dirname(path));
  return text(path);
}

/** Each checkout (or disposable E2E fixture) has its own receipt per daemon. */
export async function openRuntime({
  create = false,
  root = checkoutRoot,
  fixture,
  // As long as a slow connection needs, unlike every other Docker command.
  imagePullMs = 30 * 60_000,
}: {
  create?: boolean;
  root?: string;
  fixture?: string;
  imagePullMs?: number;
} = {}) {
  root = await realpath(root);
  const owner = await realpath(fixture ?? root);
  const identity = await stat(owner, { bigint: true });
  const scope = (device: string) =>
    JSON.stringify([root, owner, device, String(identity.ino)]);
  const directory = join(owner, ".founderos", "runtime");
  // Check each component before opening state; never follow workspace symlinks.
  if (
    !(await receiptPath(join(owner, ".founderos"), create)) ||
    !(await receiptPath(directory, create))
  )
    return undefined;
  let held: Server | undefined;
  const { run, daemon, socket } = await dockerClient(root, () => held);
  const path = join(directory, `${daemon.replaceAll(":", "_")}.json`);
  let saved = await text(path);
  if (saved === undefined && create) {
    const ports = new Set<number>();
    async function allocate() {
      const port = await freeLoopbackPort(ports);
      ports.add(port);
      return port;
    }
    const proposed: Receipt = {
      version: 1,
      scope: scope(String(identity.dev)),
      daemon,
      id: randomUUID(),
      password: {
        dev: randomBytes(24).toString("hex"),
        test: randomBytes(24).toString("hex"),
      },
      lock: { dev: await allocate(), test: await allocate() },
      // A disposable test DB never needs a stable binding across restarts.
      // Let Docker allocate and bind its loopback port in one operation.
      port: { dev: await allocate(), test: fixture ? 0 : await allocate() },
      web: await allocate(),
    };
    // Records are kept per daemon, so another daemon's record means its data stays there.
    const others = fixture
      ? []
      : (await readdir(directory)).filter(
          (name) => name.endsWith(".json") && join(directory, name) !== path,
        );
    saved = await record(path, JSON.stringify(proposed));
    if (others.length > 0)
      console.warn(
        "Warning: this checkout already has a database on another Docker daemon. A new, empty one is being set up on the current daemon; the old data stays where it was. To use it, switch the Docker context back.",
      );
  }
  if (saved === undefined) return undefined;
  const receipt = parseReceipt(saved, scope, daemon, fixture !== undefined);
  const lines = (output: string) => output.split("\n").filter(Boolean);
  const service = (kind: Kind) => (kind === "dev" ? "db" : "db-test");
  const project = (kind: Kind) => `founderos-local-${receipt.id}-${kind}`;
  const label = (kind: Kind, token: string) =>
    `${receipt.id}/${daemon}/${kind}/${token}`;
  /** Whether a create of this receipt, on this daemon, could have set it. */
  const isMarker = (kind: Kind, value: string | undefined) =>
    !!value?.startsWith(label(kind, "")) &&
    uuid.test(value.slice(label(kind, "").length));
  const journal = (kind: Kind) =>
    join(directory, `${receipt.id}.${kind}.resources`);
  const suffixed = (name: string, suffix: string | undefined) =>
    suffix ? `${name}-${suffix}` : name;
  function names(kind: Kind, state: Journal | undefined) {
    const composeProject = suffixed(project(kind), state?.suffix?.container);
    return {
      network: suffixed(`${project(kind)}_default`, state?.suffix?.network),
      volume: suffixed(`${project(kind)}_db-data`, state?.suffix?.volume),
      container: `${composeProject}-${service(kind)}-1`,
      composeProject,
    };
  }
  /** Every name whose create has an unknown outcome. */
  const abandonedNames = (kind: Kind, state: Journal) => [
    ...(state.abandoned ?? []),
    ...(state.creating ? [names(kind, state)[state.phase as Resource]] : []),
  ];
  function loopbackBinding(bindings: Bindings | undefined) {
    const ports = bindings?.["5432/tcp"];
    if (
      bindings &&
      Object.keys(bindings).length === 1 &&
      ports?.length === 1 &&
      ports[0]?.HostIp === host
    ) {
      return ports[0].HostPort;
    }
  }
  function publishedPort(ports: Bindings | undefined, kind: Kind) {
    const port = Number(loopbackBinding(ports));
    if (
      validPort(port) &&
      (receipt.port[kind] === 0 || port === receipt.port[kind])
    )
      return port;
  }
  /** Names what failed, never a password or container setting. */
  const conflict = (reason: string) =>
    new RuntimeError(
      `Runtime resources are foreign, missing or ambiguous: ${reason}. Nothing was adopted. Inspect the local Docker project and receipt.`,
    );
  /**
   * A start, stop or removal whose end was not observed. Docker may still apply
   * it later, but only to that container ID, so removing the container settles
   * it. A running container shows that a start has already taken effect.
   */
  const unsettled = (state: Journal, container: Container | undefined) =>
    state.phase === "stopping" ||
    state.phase === "removing" ||
    (state.phase === "starting" && !container?.State.Running);

  async function load(kind: Kind) {
    const contents = await text(journal(kind));
    if (contents === undefined) return undefined;
    let recorded: Journal | undefined;
    try {
      const state = JSON.parse(contents) as Journal;
      if (
        phases.includes(state.phase) &&
        (state.abandoned ?? []).every((name) =>
          name.startsWith(project(kind)),
        ) &&
        Object.values(state.suffix ?? {}).every((part) =>
          /^[0-9a-f]{8}$/.test(part),
        ) &&
        (!state.creating ||
          ["network", "volume", "container"].includes(state.phase)) &&
        // A name that is in use can never also be one we gave up on.
        (["network", "volume", "container"] as const).every(
          (resource) =>
            !state[resource] ||
            !state.abandoned?.includes(names(kind, state)[resource]),
        ) &&
        imagePattern.test(state.image) &&
        digestPattern.test(state.imageId) &&
        (state.phase === "network"
          ? state.network === undefined
          : state.network && idPattern.test(state.network)) &&
        (state.volume === undefined
          ? kind === "test" || ["network", "volume"].includes(state.phase)
          : kind === "dev" &&
            state.phase !== "volume" &&
            typeof state.volume === "string" &&
            state.volume.length > 0) &&
        (state.volume === undefined
          ? state.volumeMarker === undefined
          : isMarker(kind, state.volumeMarker)) &&
        (["network", "volume", "container"].includes(state.phase)
          ? state.container === undefined
          : state.container && idPattern.test(state.container))
      )
        recorded = state;
    } catch {
      /* Invalid metadata is not evidence of ownership. */
    }
    if (!recorded)
      throw conflict(`the runtime journal of the ${kind} database is invalid`);
    return recorded;
  }
  async function save(kind: Kind, state: Journal) {
    await record(journal(kind), JSON.stringify(state), true);
    return state;
  }
  /** Records intent first. It stays until the request is seen to have ended. */
  async function mutate(
    kind: Kind,
    pending: Journal,
    operation: () => Promise<unknown>,
  ) {
    await save(kind, pending);
    await inventory(kind);
    await operation();
  }
  async function clear(kind: Kind) {
    await rm(journal(kind));
    await syncDirectory(directory);
  }

  /**
   * Removes the receipt of a checkout that has no database left. One with
   * development data always has its journal, so its receipt stays: it holds the
   * only password. Any doubt keeps the receipt too.
   */
  async function release() {
    // Development data: do not make its commands wait for the checks below.
    if (fixture || (await text(journal("dev"))) !== undefined) return;
    const lock = await bind(receipt.lock.dev).catch(() => undefined);
    // A development command is active and relies on the receipt.
    if (!lock) return;
    try {
      // Without a journal, any object under this receipt's names refuses.
      for (const kind of ["test", "dev"] as const)
        if ((await inventory(kind)).state) return;
      await rm(path);
      await syncDirectory(directory);
      // Another daemon's receipt keeps the folders.
      await rmdir(directory);
      await rmdir(dirname(directory));
    } catch (error) {
      if (
        !(error instanceof RuntimeError) &&
        (error as NodeJS.ErrnoException).code !== "ENOTEMPTY"
      )
        throw error;
    } finally {
      await promisify(lock.close.bind(lock))();
    }
  }

  /**
   * Only objects whose identity was recorded from a successful create of ours
   * are returned. Anything else under this receipt's names is either abandoned,
   * and left alone, or a reason to refuse.
   */
  async function inventory(kind: Kind) {
    const state = await load(kind);
    const current = names(kind, state);
    const ignored = new Set(state ? abandonedNames(kind, state) : []);
    if ((await text(path)) !== saved)
      throw conflict("the runtime receipt changed during the command");
    if ((await run(["info", "--format", "{{.ID}}"])) !== daemon)
      throw conflict("another Docker daemon answered during the command");
    const listed = async (...args: string[]) => lines(await run(args));
    // Every name this runtime can create for the project starts like this.
    const own = `${project(kind)}[_-]`;
    const [containers, volumes, networks] = await Promise.all([
      listed("ps", "-a", "--format", "{{.Names}}", "--filter", `name=^/${own}`),
      listed("volume", "ls", "-q", "--filter", `name=^${own}`),
      listed(
        "network",
        "ls",
        "--format",
        "{{.Name}}",
        "--filter",
        `name=^${own}`,
      ),
    ]);
    /** Whether the current name exists; any other unaccounted one refuses. */
    function present(found: string[], name: string) {
      const all = found.filter((entry) => !ignored.has(entry));
      const other = all.find((entry) => entry !== name);
      if (other) throw conflict(`${other} is not recorded`);
      return all.length > 0;
    }
    let network: Network | undefined;
    if (present(networks, current.network)) {
      [network] = JSON.parse(
        await run(["network", "inspect", current.network]),
      ) as Network[];
      if (!network || !state?.network || network.Id !== state.network)
        throw conflict(`network ${current.network} is not the recorded one`);
    }
    // A recorded network or container may be absent (pruned). The volume may
    // not: that would be lost data.
    let volume: Volume | undefined;
    const hasVolume = present(volumes, current.volume);
    if (kind === "test" && hasVolume)
      throw conflict("the test database has an unexpected data volume");
    if (hasVolume) {
      [volume] = JSON.parse(
        await run(["volume", "inspect", current.volume]),
      ) as Volume[];
      if (
        !volume?.CreatedAt ||
        !state?.volume ||
        volume.CreatedAt !== state.volume ||
        volume.Labels?.[receiptLabel] !== state.volumeMarker
      )
        throw conflict(
          `data volume ${current.volume} is not the recorded one; its label or creation time differs`,
        );
      // A late abandoned container may mount the volume, but must not run.
      const users = await listed(
        "ps",
        "-a",
        "--format",
        "{{.Names}} {{.State}}",
        "--filter",
        `volume=${current.volume}`,
      );
      for (const user of users) {
        const [name = "", status] = user.split(" ");
        if (
          name !== current.container &&
          !(ignored.has(name) && status !== "running")
        )
          throw conflict(`container ${name} also uses the data volume`);
      }
    } else if (state?.volume)
      throw conflict(`the recorded data volume ${current.volume} is missing`);
    let container: Container | undefined;
    if (present(containers, current.container)) {
      [container] = JSON.parse(
        await run(["container", "inspect", current.container]),
      ) as Container[];
      const refuse = (reason: string) =>
        conflict(`container ${current.container} ${reason}`);
      if (!container || !state?.container || container.Id !== state.container)
        throw refuse("is not the recorded one");
      if (container.Image !== state.imageId)
        throw refuse("does not use the recorded image");
      if (container.State.Paused || container.State.Restarting)
        throw refuse("is paused or restarting");
      if (!network && (container.State.Running || !state.network))
        throw refuse("has no recorded network");
      if (
        loopbackBinding(container.HostConfig.PortBindings) !==
        String(receipt.port[kind])
      )
        throw refuse("is not published on the recorded loopback port only");
      const attachments = Object.entries(container.NetworkSettings.Networks);
      if (
        container.HostConfig.NetworkMode !== current.network ||
        attachments.some(
          ([name, entry]) =>
            name !== current.network ||
            (entry.NetworkID &&
              entry.NetworkID !== (network?.Id ?? state.network)),
        ) ||
        (container.State.Running &&
          network &&
          (attachments.length !== 1 ||
            attachments[0]?.[1].NetworkID !== network.Id ||
            !network.Containers?.[container.Id]))
      )
        throw refuse("is not attached to its own network only");
      const mounts = container.Mounts;
      const tmpfs = Object.keys(container.HostConfig.Tmpfs ?? {});
      const pgData = "/var/lib/postgresql";
      if (
        kind === "dev"
          ? !(
              volume &&
              mounts.length === 1 &&
              mounts[0]?.Type === "volume" &&
              mounts[0].Name === current.volume &&
              mounts[0].Destination === pgData &&
              mounts[0].RW &&
              !tmpfs.length
            )
          : !(
              tmpfs.length === 1 &&
              tmpfs[0] === pgData &&
              mounts.every(
                (mount) =>
                  mount.Type === "tmpfs" && mount.Destination === pgData,
              )
            )
      )
        throw refuse("does not keep its data where expected");
    }
    if (
      Object.keys(network?.Containers ?? {}).some((id) => id !== container?.Id)
    )
      throw conflict(
        `another container is attached to network ${current.network}`,
      );
    return { container, volume, network, state };
  }

  async function exclusive<T>(
    kind: Kind,
    operation: (lock: Server) => Promise<T>,
  ) {
    // A kernel-released lock avoids stale PID files and needs no writes from stop.
    let lock: Server;
    try {
      lock = await bind(receipt.lock[kind]);
    } catch {
      throw new RuntimeError(
        "Another runtime operation is active or its lock port is occupied; retry when it is free. A killed command's child process holds it until it exits.",
      );
    }
    held = lock;
    try {
      return await operation(lock);
    } finally {
      held = undefined;
      await promisify(lock.close.bind(lock))();
    }
  }

  function compose(
    kind: Kind,
    state: Journal | undefined,
    args: string[],
    token = "",
  ) {
    const current = names(kind, state);
    return run(
      [
        "compose",
        "--env-file",
        "/dev/null",
        "--project-directory",
        root,
        "-f",
        join(root, "docker-compose.yml"),
        "-f",
        join(root, "docker-compose.runtime.yml"),
        "--project-name",
        current.composeProject,
        ...args,
      ],
      {
        FOUNDEROS_DB_PASSWORD: receipt.password[kind],
        FOUNDEROS_DB_PORT: String(receipt.port.dev),
        FOUNDEROS_TEST_DB_PORT: String(receipt.port.test),
        FOUNDEROS_RUNTIME_RECEIPT: label(kind, token),
        FOUNDEROS_RUNTIME_NETWORK: current.network,
        FOUNDEROS_RUNTIME_VOLUME: current.volume,
      },
    );
  }
  const labelsFor = (kind: Kind, token: string) => [
    "--label",
    `${projectLabel}=${project(kind)}`,
    "--label",
    `${receiptLabel}=${label(kind, token)}`,
  ];

  /** Removes the recorded container by ID, keeping its network and volume. */
  async function retire(
    kind: Kind,
    state: Journal,
    container: Container | undefined,
  ) {
    if (container) {
      await mutate(kind, { ...state, phase: "removing" }, async () => {
        await run(["stop", container.Id]);
        // Without --force: a start that lands in between makes this refuse.
        await run(["rm", container.Id]);
      });
    }
    const next: Journal = { ...state, phase: "container" };
    delete next.container;
    return save(kind, next);
  }

  async function pinnedImage(kind: Kind, state: Journal | undefined) {
    const images = [
      ...new Set(
        lines(
          await compose(kind, state, ["config", "--images", service(kind)]),
        ),
      ),
    ];
    const image = images[0];
    if (!image || images.length !== 1 || !imagePattern.test(image))
      throw conflict("the Compose file does not pin one image by digest");
    return image;
  }
  async function imageIdOf(image: string) {
    const inspect = () =>
      run(["image", "inspect", "--format", "{{.Id}}", image]);
    const imageId = await inspect().catch(async () => {
      console.log("Downloading the database image. This can take minutes.");
      await run(["image", "pull", image], undefined, imagePullMs).catch(() => {
        throw new RuntimeError(
          "Could not download the database image. Check the connection and Docker, then run the command again.",
        );
      });
      return inspect();
    });
    if (!digestPattern.test(imageId))
      throw conflict("the pinned image has no valid ID");
    return imageId;
  }

  async function start(kind: Kind) {
    let observed = await inventory(kind);
    let state = observed.state;
    // Replaces the container; the data stays in the volume.
    const discard = async (current: Journal) => {
      const { container } = observed;
      const next = await retire(
        kind,
        container ? { ...current, container: container.Id } : current,
        container,
      );
      observed = await inventory(kind);
      return next;
    };
    // A create of unknown outcome: leave that name and take a fresh one.
    if (state?.creating) {
      const resource = state.phase as Resource;
      const abandoned = abandonedNames(kind, state);
      const next: Journal = { ...state, abandoned };
      do {
        next.suffix = {
          ...state.suffix,
          [resource]: randomBytes(4).toString("hex"),
        };
      } while (abandoned.includes(names(kind, next)[resource]));
      delete next.creating;
      state = await save(kind, next);
      observed = await inventory(kind);
    }
    // Unfinished, or the recorded container was removed outside FounderOS.
    if (
      state &&
      (unsettled(state, observed.container) ||
        (state.container && !observed.container))
    )
      state = await discard(state);
    const image = await pinnedImage(kind, state);
    // Fetches a new or pruned image before anything is removed or created.
    const imageId = await imageIdOf(image);
    if (!state) {
      state = { phase: "network", image, imageId };
    } else if (state.image !== image || state.imageId !== imageId) {
      if (observed.container) state = await discard(state);
      state = await save(kind, { ...state, image, imageId });
      observed = await inventory(kind);
    }
    // A removed network. A container that referred to it cannot start again.
    if (state.network && !observed.network) {
      if (observed.container) state = await discard(state);
      const next: Journal = { ...state, phase: "network" };
      delete next.network;
      state = await save(kind, next);
      observed = await inventory(kind);
    }
    if (!observed.container?.State.Running && receipt.port[kind] !== 0) {
      const probe = await bind(receipt.port[kind]).catch(() => {
        throw new RuntimeError(
          "The database loopback port is occupied; free it and retry.",
        );
      });
      await promisify(probe.close.bind(probe))();
    }
    /**
     * Journals the attempt, then creates under a fresh label token. A create can
     * succeed by returning someone else's object, so only one that carries the
     * token is ours. Otherwise the attempt stays journaled and is abandoned.
     */
    async function create(
      type: Resource,
      pending: Journal,
      request: (token: string) => Promise<unknown>,
    ) {
      await inventory(kind);
      await save(kind, { ...pending, creating: true });
      const token = randomUUID();
      const reply = await request(token);
      const [made] = JSON.parse(
        await run([type, "inspect", names(kind, pending)[type]]),
      ) as Partial<Network & Volume & Container>[];
      const labels = made?.Config?.Labels ?? made?.Labels;
      if (!made || labels?.[receiptLabel] !== label(kind, token))
        throw conflict(`this command did not create the ${type} it found`);
      return { made, reply, marker: label(kind, token) };
    }
    if (state.phase === "network") {
      const { network } = names(kind, state);
      const { made, reply: Id } = await create("network", state, (token) =>
        run([
          "network",
          "create",
          "--driver",
          "bridge",
          "--opt",
          "com.docker.network.bridge.enable_icc=false",
          ...labelsFor(kind, token),
          network,
        ]),
      );
      // The create printed the ID: a copy that replaced it since has another.
      if (typeof Id !== "string" || !idPattern.test(Id) || made.Id !== Id)
        throw conflict("the new network was replaced");
      state = await save(kind, {
        ...state,
        network: Id,
        phase: kind === "dev" && !state.volume ? "volume" : "container",
      });
    }
    if (state.phase === "volume") {
      const { volume } = names(kind, state);
      const {
        made: { CreatedAt },
        marker: volumeMarker,
      } = await create("volume", state, (token) =>
        run([
          "volume",
          "create",
          "--driver",
          "local",
          ...labelsFor(kind, token),
          volume,
        ]),
      );
      if (!CreatedAt)
        throw conflict("the new data volume has no creation time");
      state = await save(kind, {
        ...state,
        volume: CreatedAt,
        volumeMarker,
        phase: "container",
      });
    }
    observed = await inventory(kind);
    if (state.phase === "container") {
      const current = state;
      const {
        made: { Id },
      } = await create("container", current, (token) =>
        compose(
          kind,
          current,
          [
            "create",
            "--no-recreate",
            "--no-build",
            "--pull",
            "never",
            service(kind),
          ],
          token,
        ),
      );
      if (!Id || !idPattern.test(Id))
        throw conflict("the new container has no valid ID");
      state = await save(kind, { ...current, container: Id, phase: "idle" });
      observed = await inventory(kind);
    }
    const id = state.container;
    if (!observed.container || !id)
      throw conflict("the recorded container is missing");
    if (!observed.container.State.Running) {
      const idle: Journal = { ...state, phase: "idle" };
      await mutate(kind, { ...state, phase: "starting" }, () =>
        run(["start", id]),
      );
      // The Docker request has returned successfully; health is read-only.
      state = await save(kind, idle);
    }
    for (let attempt = 0; attempt < 75; attempt++) {
      const [current] = JSON.parse(
        await run(["container", "inspect", state.container!]),
      ) as Container[];
      if (
        !current?.State.Running ||
        current.State.Health?.Status === "unhealthy"
      )
        break;
      if (current.State.Health?.Status === "healthy") {
        await requirePublishedPort(
          async () => (await inventory(kind)).container,
          (ports) => publishedPort(ports, kind),
        );
        if (state.phase === "starting")
          await save(kind, { ...state, phase: "idle" });
        return state.abandoned ?? [];
      }
      await delay(1000);
    }
    throw new RuntimeError("The owned database did not become healthy.");
  }

  async function connection(kind: Kind) {
    const { container, state } = await inventory(kind);
    const port = publishedPort(container?.NetworkSettings.Ports, kind);
    if (state && ["starting", "stopping", "removing"].includes(state.phase))
      throw new RuntimeError(
        `A database start or stop did not finish. Run pnpm db${kind === "test" ? ":test" : ""}:up.`,
      );
    if (
      !state?.container ||
      !container?.State.Running ||
      container.State.Health?.Status !== "healthy" ||
      port === undefined
    ) {
      throw new RuntimeError(
        `No healthy owned database. Run pnpm db${kind === "test" ? ":test" : ""}:up.`,
      );
    }
    return {
      host,
      port,
      user: "founderos",
      database: "founderos",
      password: receipt.password[kind],
    };
  }

  async function workspacePath() {
    const settings = await readLocalSettings(root);
    const configured = settings?.FOUNDEROS_WORKSPACE_DIR;
    return configured?.startsWith("~/")
      ? join(homedir(), configured.slice(2))
      : configured ||
          join(
            homedir(),
            ".local",
            "share",
            "founderos",
            "workspaces",
            receipt.id,
          );
  }

  const restoring = join(root, ".founderos", "restoring");

  async function refuseUnfinishedRestore() {
    if ((await text(restoring)) !== undefined)
      throw new RuntimeError(
        "A restore into this checkout did not finish, so nothing starts here. Restore again into another new checkout.",
      );
  }

  /** The workspace to use. Everything that starts the app asks for it first. */
  async function workspace() {
    await refuseUnfinishedRestore();
    return assertLocalWorkspace(await workspacePath());
  }

  async function environment(kind: Kind) {
    const db = await connection(kind);
    return {
      FOUNDEROS_DB_HOST: db.host,
      FOUNDEROS_DB_NAME: db.database,
      FOUNDEROS_DB_USER: db.user,
      FOUNDEROS_DB_PASSWORD: db.password,
      FOUNDEROS_DB_PORT: String(db.port),
      FOUNDEROS_TEST_DB_PORT: String(db.port),
      FOUNDEROS_WEB_PORT: String(receipt.web),
      FOUNDEROS_RUNTIME_WEB_ID: receipt.id,
      ...(kind === "dev" &&
        !fixture && { FOUNDEROS_WORKSPACE_DIR: await workspace() }),
    };
  }

  return {
    connection,
    environment,
    exclusive,
    start,
    workspace,
    workspacePath,
    webPort: receipt.web,
    /**
     * Until a restore is done, nothing may start on what it has made so far.
     * An earlier mark stays: it can be for a database on another daemon.
     */
    async markRestoring() {
      await refuseUnfinishedRestore();
      await writeFile(restoring, "", { flag: "wx", flush: true });
    },
    unmarkRestoring: () => rm(restoring),
    /** The verified running database container, and the daemon that has it. */
    async container(kind: Kind) {
      await connection(kind);
      return { id: (await inventory(kind)).container!.Id, host: socket };
    },
    /** Whether this checkout ever made the database. Reads only. */
    async recorded(kind: Kind) {
      return (await inventory(kind)).state !== undefined;
    },
    /** Names given up after an unfinished create, to warn about. Reads only. */
    async abandoned(kind: Kind) {
      return (await inventory(kind)).state?.abandoned ?? [];
    },
    /**
     * Returns the abandoned names: the database is stopped regardless. A caller
     * that is inside `exclusive` passes its lock.
     */
    async stop(kind: Kind, lock?: Server) {
      const work = async () => {
        const { container, state } = await inventory(kind);
        if (!state) {
          if (kind === "test") await release();
          return [];
        }
        // While creating, nothing has been asked to start.
        if (!["network", "volume", "container"].includes(state.phase)) {
          if (unsettled(state, container)) {
            await retire(kind, state, container);
          } else {
            const idle: Journal = { ...state, phase: "idle" };
            if (container?.State.Running) {
              await mutate(kind, { ...state, phase: "stopping" }, () =>
                run(["stop", container.Id]),
              );
              if ((await inventory(kind)).container?.State.Running !== false)
                throw conflict("the container did not stop");
            }
            await save(kind, idle);
          }
        }
        const abandoned = abandonedNames(kind, state);
        if (kind === "dev") return abandoned;
        // Test data is in memory. Leave nothing recorded behind, however far the
        // start got: Docker has only about 30 networks for all checkouts.
        const left = await inventory(kind);
        if (left.container) await retire(kind, left.state!, left.container);
        // Docker network rm is by immutable ID and refuses active endpoints.
        if (left.network) await run(["network", "rm", left.network.Id]);
        if (abandoned.length && !fixture) return abandoned;
        if (abandoned.length)
          throw new RuntimeError(
            `A Docker create request's outcome is unknown: ${abandoned.join(", ")} may exist or still appear. The receipt is kept.`,
          );
        await clear(kind);
        await release();
        return [];
      };
      return lock ? work() : exclusive(kind, work);
    },
  };
}

export async function requireRuntime(
  options?: Parameters<typeof openRuntime>[0],
) {
  const runtime = await openRuntime(options);
  if (!runtime)
    throw new RuntimeError(
      "No local runtime receipt. Run pnpm db:up or pnpm db:test:up first.",
    );
  return runtime;
}
