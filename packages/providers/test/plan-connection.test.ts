import { spawn } from "node:child_process";
import {
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import type { ProviderHealth } from "../src/capabilities.js";
import { CONTRACT_VERSION } from "../src/primitives.js";
import {
  PLAN_DYNAMIC_CLIENT_ID,
  PLAN_STORE_ENV,
  PLAN_USAGE_SCOPE,
  buildPlanAuthorizeUrl,
  classifyPlanProfile,
  clearPlanTokens,
  createPkcePair,
  ensurePlanAccessToken,
  exchangePlanCode,
  loadOrCreatePlanHostId,
  loadPlanHealthSnapshot,
  loadPlanProfiles,
  planProfileFromTokenSet,
  planStoreDirFromEnv,
  savePlanHealthSnapshot,
  savePlanProfile,
  verifyPlanIdToken,
  withPlanConnectionLock,
  type PlanFetch,
  type PlanProfile,
  type PlanTokenSet,
} from "../src/plan-connection.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function storeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "founderos-plan-"));
  dirs.push(dir);
  return dir;
}

function profile(overrides: Partial<PlanProfile> = {}): PlanProfile {
  return {
    clientId: "oaiapp_test123",
    subject: "subject-1",
    issuer: "https://auth.openai.com",
    idToken: "id-token",
    accessToken: "access-1",
    refreshToken: "refresh-1",
    scopes: ["openid", "offline_access", PLAN_USAGE_SCOPE],
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    savedAt: new Date().toISOString(),
    ...overrides,
  };
}

function bodyText(init?: RequestInit): string {
  return typeof init?.body === "string" ? init.body : "";
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

it("builds a dynamic-registration authorize URL with PKCE and plan scopes", () => {
  const { challenge } = createPkcePair();
  const url = new URL(
    buildPlanAuthorizeUrl({
      redirectUri: "http://127.0.0.1:4100/api/codex-plan/callback",
      hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
      state: "state-1",
      nonce: "nonce-1",
      codeChallenge: challenge,
      agentNameHint: "FounderOS",
    }),
  );
  expect(url.origin + url.pathname).toBe(
    "https://auth.openai.com/api/accounts/authorize",
  );
  expect(url.searchParams.get("client_id")).toBe(PLAN_DYNAMIC_CLIENT_ID);
  expect(url.searchParams.get("agent_name_hint")).toBe("FounderOS");
  expect(url.searchParams.get("ext_agent_host_id")).toBe(
    "urn:uuid:11111111-1111-4111-8111-111111111111",
  );
  expect(url.searchParams.get("scope")).toContain(PLAN_USAGE_SCOPE);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("redirect_uri")).toBe(
    "http://127.0.0.1:4100/api/codex-plan/callback",
  );
});

it("reuses an issued client ID without the registration hint on reauthorization", () => {
  const url = new URL(
    buildPlanAuthorizeUrl({
      redirectUri: "http://127.0.0.1:4100/api/codex-plan/callback",
      hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
      state: "state-2",
      nonce: "nonce-2",
      codeChallenge: "challenge",
      clientId: "oaiapp_issued",
      agentNameHint: "FounderOS",
      idTokenHint: "previous-id-token",
    }),
  );
  expect(url.searchParams.get("client_id")).toBe("oaiapp_issued");
  expect(url.searchParams.has("agent_name_hint")).toBe(false);
  expect(url.searchParams.get("id_token_hint")).toBe("previous-id-token");
});

it("exchanges a code with the issued client ID and no secret", async () => {
  let seenUrl = "";
  let seenBody = "";
  const fetchImpl: PlanFetch = (input, init) => {
    seenUrl = String(input);
    seenBody = bodyText(init);
    return Promise.resolve(
      jsonResponse({
        access_token: "access-9",
        refresh_token: "refresh-9",
        id_token: "id-9",
        expires_in: 3600,
        token_type: "Bearer",
        scope: `openid ${PLAN_USAGE_SCOPE}`,
      }),
    );
  };
  const tokenSet = await exchangePlanCode(
    {
      code: "code-1",
      clientId: "oaiapp_issued",
      verifier: "verifier-1",
      redirectUri: "http://127.0.0.1:4100/api/codex-plan/callback",
    },
    fetchImpl,
  );
  expect(seenUrl).toBe("https://auth.openai.com/api/accounts/oauth/token");
  const body = new URLSearchParams(seenBody);
  expect(body.get("grant_type")).toBe("authorization_code");
  expect(body.get("client_id")).toBe("oaiapp_issued");
  expect(body.has("client_secret")).toBe(false);
  expect(tokenSet.accessToken).toBe("access-9");
  expect(tokenSet.scopes).toContain(PLAN_USAGE_SCOPE);
  expect(Date.parse(tokenSet.expiresAt)).toBeGreaterThan(Date.now());
});

it("maps token endpoint failures to billing states", async () => {
  const rejected = exchangePlanCode(
    {
      code: "x",
      clientId: "c",
      verifier: "v",
      redirectUri: "http://127.0.0.1/cb",
    },
    () => Promise.resolve(jsonResponse({ error: "invalid_grant" }, 400)),
  );
  await expect(rejected).rejects.toMatchObject({
    billingStatus: "sign_in_required",
    providerError: "invalid_grant",
  });
  const unavailable = exchangePlanCode(
    {
      code: "x",
      clientId: "c",
      verifier: "v",
      redirectUri: "http://127.0.0.1/cb",
    },
    () => Promise.resolve(jsonResponse({ error: "server_error" }, 503)),
  );
  await expect(unavailable).rejects.toMatchObject({
    billingStatus: "temporarily_unavailable",
  });
});

function signIdToken(
  privateKey: KeyObject,
  claims: Record<string, unknown>,
): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", kid: "test-key" });
  const payload = encode(claims);
  const signature = cryptoSign(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    privateKey,
  ).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

it("verifies an ID token against the JWKS and rejects nonce or signature tampering", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid: "test-key",
    alg: "RS256",
    use: "sig",
  };
  const fetchImpl: PlanFetch = (_input, init) => {
    // The key request is bounded in time, like every other call.
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return Promise.resolve(jsonResponse({ keys: [jwk] }));
  };
  const claims = {
    iss: "https://auth.openai.com",
    aud: "oaiapp_issued",
    sub: "subject-9",
    exp: Math.floor(Date.now() / 1000) + 600,
    nonce: "nonce-9",
  };
  const options = {
    audience: "oaiapp_issued",
    nonce: "nonce-9",
    issuer: "https://auth.openai.com",
    jwksUri: "https://auth.openai.com/jwks.json",
  };
  await expect(
    verifyPlanIdToken(signIdToken(privateKey, claims), options, fetchImpl),
  ).resolves.toEqual({ subject: "subject-9" });
  await expect(
    verifyPlanIdToken(
      signIdToken(privateKey, { ...claims, nonce: "other" }),
      options,
      fetchImpl,
    ),
  ).rejects.toMatchObject({ code: "invalid_id_token" });
  const [header, payload, signature] = signIdToken(privateKey, claims).split(
    ".",
  ) as [string, string, string];
  const bytes = Buffer.from(signature, "base64url");
  bytes[bytes.length - 1]! ^= 1;
  const tampered = `${header}.${payload}.${bytes.toString("base64url")}`;
  await expect(
    verifyPlanIdToken(tampered, options, fetchImpl),
  ).rejects.toMatchObject({ code: "invalid_id_token" });
});

it("classifies stored profiles without touching the network", () => {
  const now = Date.now();
  expect(classifyPlanProfile(null, now).billingStatus).toBe("sign_in_required");
  expect(
    classifyPlanProfile(
      profile({ accessToken: null, refreshToken: null, scopes: [] }),
      now,
    ).state,
  ).toBe("signed_out");
  const consent = classifyPlanProfile(
    profile({ scopes: ["openid", "profile", "email"] }),
    now,
  );
  expect(consent.state).toBe("consent_required");
  expect(consent.billingStatus).toBe("consent_required");
  expect(classifyPlanProfile(profile(), now).state).toBe("ready");
  expect(
    classifyPlanProfile(
      profile({ expiresAt: new Date(now - 1000).toISOString() }),
      now,
    ).state,
  ).toBe("refreshable");
});

it("persists a stable host ID and owner-only profiles, and clears tokens on sign-out", async () => {
  const dir = await storeDir();
  const hostId = await loadOrCreatePlanHostId(dir);
  expect(hostId).toMatch(/^urn:uuid:/);
  await expect(loadOrCreatePlanHostId(dir)).resolves.toBe(hostId);

  await savePlanProfile(dir, profile());
  const [loaded] = await loadPlanProfiles(dir);
  expect(loaded?.accessToken).toBe("access-1");
  const file = await readFile(
    join(dir, "profiles", "oaiapp_test123.json"),
    "utf8",
  );
  expect(file).toContain("access-1");
  const mode = (await stat(join(dir, "profiles", "oaiapp_test123.json"))).mode;
  expect(mode & 0o077).toBe(0);

  await clearPlanTokens(dir, "oaiapp_test123");
  const [cleared] = await loadPlanProfiles(dir);
  expect(cleared?.clientId).toBe("oaiapp_test123");
  expect(cleared?.accessToken).toBeNull();
  expect(cleared?.refreshToken).toBeNull();
  expect(classifyPlanProfile(cleared ?? null).state).toBe("signed_out");
});

it("builds a stored profile from a verified token set", () => {
  const tokenSet: PlanTokenSet = {
    accessToken: "a",
    refreshToken: "r",
    idToken: "i",
    scopes: [PLAN_USAGE_SCOPE],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const stored = planProfileFromTokenSet(tokenSet, {
    clientId: "oaiapp_x",
    subject: "subject-x",
    issuer: "https://auth.openai.com",
  });
  expect(stored.clientId).toBe("oaiapp_x");
  expect(stored.subject).toBe("subject-x");
});

it("returns a ready token without refreshing, and refuses cleanly with no profile", async () => {
  const dir = await storeDir();
  const noFetch: PlanFetch = () =>
    Promise.reject(new Error("must not be called"));
  const missing = await ensurePlanAccessToken(dir, { fetchImpl: noFetch });
  expect(missing.status).toBe("unavailable");
  expect(missing.classification.billingStatus).toBe("sign_in_required");

  await savePlanProfile(dir, profile());
  const ready = await ensurePlanAccessToken(dir, { fetchImpl: noFetch });
  expect(ready.status).toBe("ready");
  if (ready.status === "ready") expect(ready.accessToken).toBe("access-1");
});

it("refreshes an expired token once, stores the rotation, and reuses it", async () => {
  const dir = await storeDir();
  await savePlanProfile(
    dir,
    profile({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
  );
  let calls = 0;
  const fetchImpl: PlanFetch = (_input, init) => {
    calls += 1;
    const body = new URLSearchParams(bodyText(init));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("client_id")).toBe("oaiapp_test123");
    expect(body.get("refresh_token")).toBe("refresh-1");
    expect(body.has("scope")).toBe(false);
    return Promise.resolve(
      jsonResponse({
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_in: 3600,
        scope: `openid offline_access ${PLAN_USAGE_SCOPE}`,
      }),
    );
  };
  const first = await ensurePlanAccessToken(dir, { fetchImpl });
  expect(first.status).toBe("ready");
  if (first.status === "ready") expect(first.accessToken).toBe("access-2");
  const [stored] = await loadPlanProfiles(dir);
  expect(stored?.refreshToken).toBe("refresh-2");

  const second = await ensurePlanAccessToken(dir, { fetchImpl });
  expect(second.status).toBe("ready");
  expect(calls).toBe(1);
});

it("clears tokens after a terminal refresh failure but keeps the mapping", async () => {
  const dir = await storeDir();
  await savePlanProfile(
    dir,
    profile({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
  );
  const fetchImpl: PlanFetch = () =>
    Promise.resolve(jsonResponse({ error: "invalid_grant" }, 400));
  const result = await ensurePlanAccessToken(dir, { fetchImpl });
  expect(result.status).toBe("unavailable");
  expect(result.classification.billingStatus).toBe("sign_in_required");
  const [stored] = await loadPlanProfiles(dir);
  expect(stored?.clientId).toBe("oaiapp_test123");
  expect(stored?.refreshToken).toBeNull();
});

it("clears tokens for every documented terminal refresh code but keeps them on transient failures", async () => {
  for (const code of ["invalid_refresh_token", "refresh_token_reused"]) {
    const dir = await storeDir();
    await savePlanProfile(
      dir,
      profile({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
    );
    const fetchImpl: PlanFetch = () =>
      Promise.resolve(jsonResponse({ error: code }, 400));
    const result = await ensurePlanAccessToken(dir, { fetchImpl });
    expect(result.status).toBe("unavailable");
    expect(result.classification.billingStatus).toBe("sign_in_required");
    expect((await loadPlanProfiles(dir))[0]?.refreshToken).toBeNull();
  }

  const dir = await storeDir();
  await savePlanProfile(
    dir,
    profile({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
  );
  const transient: PlanFetch = () =>
    Promise.resolve(jsonResponse({ error: "server_error" }, 503));
  const result = await ensurePlanAccessToken(dir, { fetchImpl: transient });
  expect(result.classification.billingStatus).toBe("temporarily_unavailable");
  expect((await loadPlanProfiles(dir))[0]?.refreshToken).toBe("refresh-1");
});

it("does not return ready when a refresh response drops plan permission", async () => {
  const dir = await storeDir();
  await savePlanProfile(
    dir,
    profile({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
  );
  const fetchImpl: PlanFetch = () =>
    Promise.resolve(
      jsonResponse({
        access_token: "access-reduced",
        refresh_token: "refresh-2",
        expires_in: 3600,
        scope: "openid profile email",
      }),
    );
  const result = await ensurePlanAccessToken(dir, { fetchImpl });
  expect(result.status).toBe("unavailable");
  expect(result.classification.state).toBe("consent_required");
  expect(result.classification.billingStatus).toBe("consent_required");
});

it("serializes store lock holders across writers", async () => {
  const dir = await storeDir();
  let active = 0;
  let maxActive = 0;
  const task = () =>
    withPlanConnectionLock(dir, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
    });
  await Promise.all([task(), task(), task()]);
  expect(maxActive).toBe(1);
});

it("does not let an in-flight refresh revive tokens cleared by sign-out", async () => {
  const dir = await storeDir();
  await savePlanProfile(
    dir,
    profile({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
  );
  let releaseFetch: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  let fetchEntered = false;
  const fetchImpl: PlanFetch = () => {
    fetchEntered = true;
    return gate.then(() =>
      jsonResponse({
        access_token: "access-revived",
        refresh_token: "refresh-revived",
        expires_in: 3600,
        scope: `openid offline_access ${PLAN_USAGE_SCOPE}`,
      }),
    );
  };
  const refreshing = ensurePlanAccessToken(dir, { fetchImpl });
  for (let i = 0; i < 200 && !fetchEntered; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(fetchEntered).toBe(true);
  const clearing = withPlanConnectionLock(dir, async () => {
    await clearPlanTokens(dir, "oaiapp_test123");
  });
  releaseFetch?.();
  await refreshing;
  await clearing;
  const [stored] = await loadPlanProfiles(dir);
  expect(stored?.accessToken).toBeNull();
  expect(stored?.refreshToken).toBeNull();
  expect(classifyPlanProfile(stored ?? null).state).toBe("signed_out");
});

it("does not let a stale refresh failure clear a newer sign-in", async () => {
  const dir = await storeDir();
  await savePlanProfile(
    dir,
    profile({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
  );
  let releaseFetch: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  let fetchEntered = false;
  const fetchImpl: PlanFetch = () => {
    fetchEntered = true;
    return gate.then(() => jsonResponse({ error: "invalid_grant" }, 400));
  };
  const refreshing = ensurePlanAccessToken(dir, { fetchImpl });
  for (let i = 0; i < 200 && !fetchEntered; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(fetchEntered).toBe(true);
  const newer = withPlanConnectionLock(dir, async () => {
    await savePlanProfile(
      dir,
      profile({
        accessToken: "access-new",
        refreshToken: "refresh-new",
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    );
  });
  releaseFetch?.();
  await refreshing;
  await newer;
  const [stored] = await loadPlanProfiles(dir);
  expect(stored?.accessToken).toBe("access-new");
  expect(stored?.refreshToken).toBe("refresh-new");
});

it("round-trips a worker health snapshot without credentials", async () => {
  const dir = await storeDir();
  const health: ProviderHealth = {
    contractVersion: CONTRACT_VERSION,
    providerId: "codex-app-server",
    status: "degraded",
    checkedAt: new Date().toISOString(),
    runtimeVersion: "codex-cli 0.176.0",
    auth: { status: "signed_in", method: "chatgpt" },
    billing: {
      mode: "plan",
      status: "usage_limited",
      resetsAt: null,
      usageSettingsUrl: "https://chatgpt.com/settings/usage",
    },
    message: null,
  };
  await savePlanHealthSnapshot(dir, health, "key-1");
  await expect(loadPlanHealthSnapshot(dir)).resolves.toEqual({
    credentialKey: "key-1",
    health,
  });
  await expect(loadPlanHealthSnapshot(await storeDir())).resolves.toBeNull();
});

it("does not admit a second writer while the holder is paused in its section", async () => {
  const dir = await storeDir();
  let active = 0;
  let maxActive = 0;
  let entries = 0;
  let releaseHolder: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseHolder = resolve;
  });
  const enter = () => {
    entries += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
  };
  const holder = withPlanConnectionLock(
    dir,
    async () => {
      enter();
      await gate;
      active -= 1;
    },
    { timeoutMs: 3_000 },
  );
  for (let i = 0; i < 400 && entries === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(entries).toBe(1);
  const waiter = withPlanConnectionLock(
    dir,
    () => {
      enter();
      active -= 1;
      return Promise.resolve();
    },
    { timeoutMs: 3_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(entries).toBe(1);
  releaseHolder?.();
  await Promise.all([holder, waiter]);
  expect(entries).toBe(2);
  expect(maxActive).toBe(1);
});

it("times out a contender without disturbing the holder", async () => {
  const dir = await storeDir();
  let entered = false;
  let contenderEntered = false;
  let releaseHolder: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseHolder = resolve;
  });
  const holder = withPlanConnectionLock(
    dir,
    async (lock) => {
      entered = true;
      await gate;
      return lock.stillOwns();
    },
    { timeoutMs: 3_000 },
  );
  for (let i = 0; i < 400 && !entered; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(entered).toBe(true);
  const contender = withPlanConnectionLock(
    dir,
    () => {
      contenderEntered = true;
      return Promise.resolve();
    },
    { timeoutMs: 150 },
  );
  await expect(contender).rejects.toMatchObject({
    billingStatus: "temporarily_unavailable",
  });
  expect(contenderEntered).toBe(false);
  releaseHolder?.();
  await expect(holder).resolves.toBe(true);
});

it("recovers promptly when a lock holder process dies", async () => {
  const dir = await storeDir();
  const lockPath = join(dir, ".lock");
  const script = `
import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
sys.stdout.write("LOCKED\\n")
sys.stdout.flush()
while sys.stdin.buffer.read(65536):
    pass
`;
  const holder = spawn("python3", ["-c", script, lockPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  holder.stderr?.resume();
  const exited = new Promise<void>((resolve) => {
    holder.once("exit", () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("lock helper did not acquire")),
      3_000,
    );
    holder.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("LOCKED")) {
        clearTimeout(timer);
        resolve();
      }
    });
    void exited.then(() => {
      clearTimeout(timer);
      reject(new Error("lock helper exited early"));
    });
  });
  holder.kill("SIGKILL");
  await exited;
  let entered = false;
  await withPlanConnectionLock(
    dir,
    () => {
      entered = true;
      return Promise.resolve();
    },
    { timeoutMs: 3_000 },
  );
  expect(entered).toBe(true);
});

it("does not land a commit after the lock helper dies", async () => {
  const dir = await storeDir();
  await savePlanProfile(dir, profile());
  const target = join(dir, "profiles", "oaiapp_test123.json");
  let commitResult: boolean | undefined;
  await withPlanConnectionLock(dir, async (lock) => {
    process.kill(lock.pid, "SIGKILL");
    for (let i = 0; i < 200 && (await lock.stillOwns()); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await lock.stillOwns()).toBe(false);
    const tmp = join(dir, "profiles", "revive.tmp");
    await writeFile(tmp, JSON.stringify(profile({ accessToken: "revived" })));
    commitResult = await lock.commit(tmp, target);
  });
  expect(commitResult).toBe(false);
  expect((await loadPlanProfiles(dir))[0]?.accessToken).toBe("access-1");
  await withPlanConnectionLock(dir, async (lock) => {
    await savePlanProfile(
      dir,
      profile({ accessToken: null, refreshToken: null, scopes: [] }),
      lock.commit,
    );
  });
  expect((await loadPlanProfiles(dir))[0]?.accessToken).toBeNull();
});

it("linearizes a commit killed mid-flight before a successor writes", async () => {
  const dir = await storeDir();
  await savePlanProfile(dir, profile());
  const target = join(dir, "profiles", "oaiapp_test123.json");
  await withPlanConnectionLock(dir, async (lock) => {
    const tmp = join(dir, "profiles", "revive.tmp");
    await writeFile(tmp, JSON.stringify(profile({ accessToken: "revived" })));
    const committing = lock.commit(tmp, target);
    process.kill(lock.pid, "SIGKILL");
    await committing;
  });
  await withPlanConnectionLock(dir, async (lock) => {
    await savePlanProfile(
      dir,
      profile({ accessToken: null, refreshToken: null, scopes: [] }),
      lock.commit,
    );
  });
  expect((await loadPlanProfiles(dir))[0]?.accessToken).toBeNull();
});

it("acquires over an abandoned empty lock anchor file", async () => {
  const dir = await storeDir();
  await writeFile(join(dir, ".lock"), "");
  let entered = false;
  await withPlanConnectionLock(
    dir,
    () => {
      entered = true;
      return Promise.resolve();
    },
    { timeoutMs: 3_000 },
  );
  expect(entered).toBe(true);
});

it("adds prompt=consent only for explicit consent recovery", () => {
  const base = {
    redirectUri: "http://127.0.0.1:4100/api/codex-plan/callback",
    hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
    state: "state-1",
    nonce: "nonce-1",
    codeChallenge: "challenge",
    clientId: "oaiapp_issued",
  };
  expect(new URL(buildPlanAuthorizeUrl(base)).searchParams.has("prompt")).toBe(
    false,
  );
  expect(
    new URL(
      buildPlanAuthorizeUrl({ ...base, promptConsent: true }),
    ).searchParams.get("prompt"),
  ).toBe("consent");
});

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const planDirSetting = (dir: string) => () =>
  planStoreDirFromEnv({ [PLAN_STORE_ENV]: dir });
const outsideRefusal = /outside the source tree/;

it("refuses a plan folder inside the checkout, also one that does not exist yet", () => {
  for (const dir of [
    checkout,
    join(checkout, "not-yet", "plan"),
    join(checkout, "packages", "..", "plan"),
    "relative/plan",
  ])
    expect(planDirSetting(dir), dir).toThrow(outsideRefusal);
});

it("refuses a plan folder that reaches the checkout through a link", async () => {
  const dir = await mkdtemp(join(tmpdir(), "founderos-plan-link-"));
  dirs.push(dir);
  await symlink(checkout, join(dir, "link"));
  expect(planDirSetting(join(dir, "link", "plan"))).toThrow(outsideRefusal);
  expect(planDirSetting(join(dir, "plan"))()).toBe(join(dir, "plan"));
  await symlink(join(dir, "missing"), join(dir, "dangling"));
  expect(planDirSetting(join(dir, "dangling"))).toThrow(outsideRefusal);
  expect(planDirSetting(join(dir, "dangling", "plan"))).toThrow(outsideRefusal);
});

it("refuses a plan folder inside any Git checkout, a linked worktree included", async () => {
  const dir = await mkdtemp(join(tmpdir(), "founderos-plan-git-"));
  dirs.push(dir);
  await mkdir(join(dir, "main", ".git"), { recursive: true });
  await mkdir(join(dir, "linked"));
  // A linked worktree has a .git file that names its main repository.
  await writeFile(join(dir, "linked", ".git"), "gitdir: ../main/.git\n");
  expect(planDirSetting(join(dir, "main", "plan"))).toThrow(outsideRefusal);
  expect(planDirSetting(join(dir, "linked", "deep", "plan"))).toThrow(
    outsideRefusal,
  );
});

it("refuses the checkout under another letter case where case does not matter", (context) => {
  const upper = checkout.toUpperCase();
  // Only a disk that ignores case has the folder under this name.
  if (upper === checkout || !existsSync(upper)) return context.skip();
  expect(planDirSetting(join(upper, "plan"))).toThrow(outsideRefusal);
});
