import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
  type JsonWebKey,
} from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { BillingStatus } from "./billing.js";
import { providerHealthSchema, type ProviderHealth } from "./capabilities.js";
import { timestampSchema } from "./primitives.js";

/**
 * FounderOS's own Sign in with ChatGPT plan connection.
 *
 * OpenAI documents this flow for open-source and locally run apps. FounderOS
 * is proprietary and meant for its owner's own local installation; whether
 * any other use is allowed is unconfirmed. The flow is implemented directly:
 * dynamic client registration at first sign-in, PKCE, ID-token verification
 * against the published JWKS, refresh-token renewal and revocation on
 * sign-out. Credentials stay in a protected local store outside the source
 * tree; nothing here may be exposed to the browser, logs or model context.
 */

export const PLAN_AUTHORIZE_URL =
  "https://auth.openai.com/api/accounts/authorize";
export const PLAN_TOKEN_URL =
  "https://auth.openai.com/api/accounts/oauth/token";
export const PLAN_DISCOVERY_URL =
  "https://auth.openai.com/.well-known/openid-configuration";
export const PLAN_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const PLAN_USAGE_SCOPE = "chatgpt.tokens.use.direct";
export const PLAN_RESOURCE = "https://api.openai.com/v1";
export const PLAN_STORE_ENV = "FOUNDEROS_CHATGPT_PLAN_DIR";
/**
 * The one registered app name. Used as the OAuth `agent_name_hint` at
 * dynamic registration and as the App Server `clientInfo` name/title, so
 * registration and runtime attribution always agree.
 */
export const PLAN_CLIENT_NAME = "FounderOS";
export const PLAN_CLIENT_TITLE = "FounderOS";

const CLOCK_SKEW_MS = 30_000;

/** Bound every OpenAI auth network call so no lock holder waits unbounded. */
const PLAN_NETWORK_TIMEOUT_MS = 15_000;

function planNetworkSignal(): AbortSignal {
  return AbortSignal.timeout(PLAN_NETWORK_TIMEOUT_MS);
}

/**
 * Refresh errors after which the refresh token is unusable and credentials
 * are cleared (OpenAI errors-and-recovery guide). `invalid_client` is a
 * configuration error and is deliberately not terminal.
 */
const TERMINAL_REFRESH_ERRORS = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

export function isTerminalRefreshError(providerError: string | null): boolean {
  return providerError !== null && TERMINAL_REFRESH_ERRORS.has(providerError);
}

export type PlanFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type PlanConnectionErrorCode =
  | "invalid_response"
  | "invalid_id_token"
  | "token_rejected"
  | "temporarily_unavailable";

export class PlanConnectionError extends Error {
  readonly code: PlanConnectionErrorCode;
  /** Provider error string from the token endpoint, when one was reported. */
  readonly providerError: string | null;
  /** Billing state this failure implies, per the recovery table. */
  readonly billingStatus: BillingStatus;

  constructor(
    code: PlanConnectionErrorCode,
    message: string,
    billingStatus: BillingStatus,
    providerError: string | null = null,
  ) {
    super(message);
    this.name = "PlanConnectionError";
    this.code = code;
    this.billingStatus = billingStatus;
    this.providerError = providerError;
  }
}

/**
 * The folder as the disk names it, also when its last parts do not exist
 * yet: links are followed and, where case does not matter, the spelling
 * on disk is used.
 */
function canonicalPath(path: string): string | null {
  let existing = resolve(path);
  const missing: string[] = [];
  while (!existsSync(existing)) {
    // A dangling link is not a folder yet to be created: where it leads is unknown.
    if (lstatSync(existing, { throwIfNoEntry: false })) return null;
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(realpathSync.native(existing), ...missing);
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"))
  );
}

/** Nearest folder at or above `path` that holds `name`. */
function ancestorWith(path: string, name: string): string | null {
  for (let dir = path; ; dir = dirname(dir)) {
    if (existsSync(join(dir, name))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * Store directory from env. Missing is unconfigured. A relative path, or a
 * folder inside this source tree or inside any Git checkout (a linked
 * worktree included), is an error: tokens there could be committed.
 */
export function planStoreDirFromEnv(env: NodeJS.ProcessEnv): string | null {
  const dir = env[PLAN_STORE_ENV];
  if (!dir) return null;
  const refusal = new Error(
    "ChatGPT plan connection requires an absolute store directory outside the source tree.",
  );
  if (!isAbsolute(dir)) throw refusal;
  const store = canonicalPath(dir);
  const sourceRoot = ancestorWith(
    realpathSync.native(dirname(fileURLToPath(import.meta.url))),
    "pnpm-workspace.yaml",
  );
  if (
    store === null ||
    (sourceRoot !== null && isInside(store, sourceRoot)) ||
    ancestorWith(store, ".git") !== null
  ) {
    throw refusal;
  }
  return dir;
}

export const planProfileSchema = z.strictObject({
  clientId: z.string().min(1),
  subject: z.string().min(1),
  issuer: z.string().min(1),
  idToken: z.string().min(1).nullable(),
  accessToken: z.string().min(1).nullable(),
  refreshToken: z.string().min(1).nullable(),
  scopes: z.array(z.string().min(1)),
  expiresAt: timestampSchema.nullable(),
  savedAt: timestampSchema,
});
export type PlanProfile = z.infer<typeof planProfileSchema>;

const hostFileSchema = z.strictObject({
  hostId: z.string().regex(/^urn:uuid:[0-9a-fA-F-]{36}$/),
});

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function profileFileName(clientId: string): string {
  return `${clientId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`;
}

/**
 * Commit a prepared temp file into place. When holding the store lock,
 * this is performed by the lock-owning helper process itself (see
 * withPlanConnectionLock), so the rename is linearized under the
 * kernel lock: it either lands while this holder owns the lock, or
 * not at all.
 */
export type PlanCommit = (
  tmpPath: string,
  targetPath: string,
) => Promise<boolean>;

async function writePrivateJson(
  path: string,
  value: unknown,
  commit?: PlanCommit,
): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (commit) {
    if (!(await commit(tmp, path))) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new PlanConnectionError(
        "temporarily_unavailable",
        "ChatGPT plan store changed during the write.",
        "temporarily_unavailable",
      );
    }
  } else {
    await rename(tmp, path);
  }
  await chmod(path, 0o600);
}

export async function ensurePlanStore(dir: string): Promise<void> {
  await mkdir(join(dir, "profiles"), { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
}

/** One stable host ID per installation, reused across restarts and profiles. */
export async function loadOrCreatePlanHostId(dir: string): Promise<string> {
  await ensurePlanStore(dir);
  const path = join(dir, "chatgpt-host.json");
  try {
    const parsed = hostFileSchema.safeParse(
      JSON.parse(await readFile(path, "utf8")) as unknown,
    );
    if (parsed.success) return parsed.data.hostId;
  } catch {
    // A missing or unreadable host file is replaced below.
  }
  const hostId = `urn:uuid:${randomUUID()}`;
  await writePrivateJson(path, { hostId });
  return hostId;
}

export async function loadPlanProfiles(dir: string): Promise<PlanProfile[]> {
  return (await readProfiles(dir)).map((entry) => entry.profile);
}

async function readProfiles(
  dir: string,
): Promise<{ name: string; profile: PlanProfile }[]> {
  let names: string[];
  try {
    names = await readdir(join(dir, "profiles"));
  } catch {
    return [];
  }
  const profiles: { name: string; profile: PlanProfile }[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = planProfileSchema.safeParse(
        JSON.parse(
          await readFile(join(dir, "profiles", name), "utf8"),
        ) as unknown,
      );
      if (parsed.success) profiles.push({ name, profile: parsed.data });
    } catch {
      // An unreadable or malformed record is ignored, never trusted.
    }
  }
  return profiles;
}

export async function savePlanProfile(
  dir: string,
  profile: PlanProfile,
  commit?: PlanCommit,
): Promise<void> {
  await ensurePlanStore(dir);
  await writePrivateJson(
    join(dir, "profiles", profileFileName(profile.clientId)),
    planProfileSchema.parse(profile),
    commit,
  );
}

/** Clear tokens but retain the client/account mapping for reauthorization. */
export async function clearPlanTokens(
  dir: string,
  clientId: string,
  now: Date = new Date(),
  commit?: PlanCommit,
): Promise<void> {
  const profiles = await loadPlanProfiles(dir);
  const profile = profiles.find((entry) => entry.clientId === clientId);
  if (!profile) return;
  await savePlanProfile(
    dir,
    {
      ...profile,
      idToken: null,
      accessToken: null,
      refreshToken: null,
      scopes: [],
      expiresAt: null,
      savedAt: now.toISOString(),
    },
    commit,
  );
}

/** The names the store writes: a profile, and the temporary file of a write. */
const profileFile = /^[A-Za-z0-9_-]+\.json(\.\d+\.tmp)?$/;

/**
 * Removes every file that can hold tokens beside the profiles themselves: what
 * an interrupted write left, a damaged record, or a copy of a profile. Any other
 * file is left alone. Returns whether one of them could not be read. Only the
 * holder of the store lock may call it.
 */
export async function removeUnreadableProfiles(dir: string): Promise<boolean> {
  const readable = new Map(
    (await readProfiles(dir)).map((entry) => [
      entry.name,
      entry.name === profileFileName(entry.profile.clientId),
    ]),
  );
  const profiles = join(dir, "profiles");
  const others = (await readdir(profiles, { withFileTypes: true })).filter(
    (entry) =>
      !entry.isDirectory() &&
      !readable.get(entry.name) &&
      (readable.has(entry.name) || profileFile.test(entry.name)),
  );
  for (const { name } of others)
    await rm(join(profiles, name), { force: true });
  return others.some(({ name }) => !readable.has(name));
}

/** The active profile is the most recently saved one that still holds tokens. */
export function activePlanProfile(
  profiles: readonly PlanProfile[],
): PlanProfile | null {
  if (profiles.length === 0) return null;
  const sorted = [...profiles].sort((a, b) =>
    b.savedAt.localeCompare(a.savedAt),
  );
  return (
    sorted.find(
      (entry) => entry.accessToken !== null || entry.refreshToken !== null,
    ) ??
    sorted[0] ??
    null
  );
}

export function planCredentialKey(profile: PlanProfile | null): string {
  if (!profile) return "none";
  return sha256Hex(
    [
      profile.clientId,
      profile.savedAt,
      profile.expiresAt ?? "",
      profile.scopes.join(" "),
    ].join("|"),
  ).slice(0, 32);
}

export type PlanConnectionClassification = {
  state:
    "missing" | "signed_out" | "consent_required" | "refreshable" | "ready";
  billingStatus: BillingStatus;
  planEnabled: boolean;
  expiresAt: string | null;
};

/** Pure classification of a stored profile. No network, no mutation. */
export function classifyPlanProfile(
  profile: PlanProfile | null,
  nowMs: number = Date.now(),
): PlanConnectionClassification {
  if (!profile) {
    return {
      state: "missing",
      billingStatus: "sign_in_required",
      planEnabled: false,
      expiresAt: null,
    };
  }
  if (profile.accessToken === null && profile.refreshToken === null) {
    return {
      state: "signed_out",
      billingStatus: "sign_in_required",
      planEnabled: false,
      expiresAt: profile.expiresAt,
    };
  }
  if (!profile.scopes.includes(PLAN_USAGE_SCOPE)) {
    // Identity alone never enables plan requests.
    return {
      state: "consent_required",
      billingStatus: "consent_required",
      planEnabled: false,
      expiresAt: profile.expiresAt,
    };
  }
  const expiresAtMs = profile.expiresAt
    ? Date.parse(profile.expiresAt)
    : Number.NaN;
  if (Number.isFinite(expiresAtMs) && expiresAtMs - CLOCK_SKEW_MS > nowMs) {
    return {
      state: "ready",
      billingStatus: "active",
      planEnabled: true,
      expiresAt: profile.expiresAt,
    };
  }
  return {
    state: "refreshable",
    billingStatus: "unknown",
    planEnabled: true,
    expiresAt: profile.expiresAt,
  };
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function randomPlanValue(): string {
  return randomBytes(32).toString("base64url");
}

export function buildPlanAuthorizeUrl(options: {
  redirectUri: string;
  hostId: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  /** Omit for first-time dynamic registration. */
  clientId?: string;
  /** App name for dynamic registration only; must match the App Server clientInfo name. */
  agentNameHint?: string;
  idTokenHint?: string;
  /**
   * Explicit consent recovery after plan usage was declined or not granted:
   * repeat OAuth with the saved client ID and `prompt=consent` so the owner
   * sees the consent screen again. Ordinary sign-ins never set this.
   */
  promptConsent?: boolean;
}): string {
  const url = new URL(PLAN_AUTHORIZE_URL);
  url.searchParams.set("client_id", options.clientId ?? PLAN_DYNAMIC_CLIENT_ID);
  if (!options.clientId && options.agentNameHint) {
    url.searchParams.set("agent_name_hint", options.agentNameHint);
  }
  url.searchParams.set("ext_agent_host_id", options.hostId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set(
    "scope",
    `openid profile email offline_access resource.invoke ${PLAN_USAGE_SCOPE}`,
  );
  url.searchParams.set("resource", PLAN_RESOURCE);
  url.searchParams.set("state", options.state);
  url.searchParams.set("nonce", options.nonce);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("code_challenge", options.codeChallenge);
  if (options.idTokenHint)
    url.searchParams.set("id_token_hint", options.idTokenHint);
  if (options.promptConsent) url.searchParams.set("prompt", "consent");
  return url.toString();
}

export type PlanTokenSet = {
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  scopes: string[];
  expiresAt: string;
};

function billingStatusForProviderError(
  providerError: string,
  httpStatus: number,
): BillingStatus {
  if (providerError.includes("not_eligible")) return "not_eligible";
  if (providerError.includes("usage_limit")) return "usage_limited";
  if (providerError.includes("consent")) return "consent_required";
  if (isTerminalRefreshError(providerError)) return "sign_in_required";
  if (httpStatus >= 500) return "temporarily_unavailable";
  return "unknown";
}

async function tokenRequest(
  body: URLSearchParams,
  fetchImpl: PlanFetch,
): Promise<PlanTokenSet> {
  let response: Response;
  try {
    response = await fetchImpl(PLAN_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: planNetworkSignal(),
    });
  } catch {
    throw new PlanConnectionError(
      "temporarily_unavailable",
      "ChatGPT plan token endpoint could not be reached.",
      "temporarily_unavailable",
    );
  }
  const payload: unknown = await response.json().catch(() => null);
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  if (!response.ok) {
    const providerError =
      typeof record.error === "string" ? record.error : "unknown_error";
    const billingStatus = billingStatusForProviderError(
      providerError,
      response.status,
    );
    throw new PlanConnectionError(
      billingStatus === "temporarily_unavailable"
        ? "temporarily_unavailable"
        : "token_rejected",
      "ChatGPT plan token request was refused.",
      billingStatus,
      providerError,
    );
  }
  const accessToken = record.access_token;
  const expiresIn = record.expires_in;
  if (
    typeof accessToken !== "string" ||
    accessToken.length === 0 ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw new PlanConnectionError(
      "invalid_response",
      "ChatGPT plan token response was incomplete.",
      "unknown",
    );
  }
  return {
    accessToken,
    refreshToken:
      typeof record.refresh_token === "string" ? record.refresh_token : null,
    idToken: typeof record.id_token === "string" ? record.id_token : null,
    scopes:
      typeof record.scope === "string"
        ? record.scope.split(" ").filter((scope) => scope.length > 0)
        : [],
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

export function exchangePlanCode(
  options: {
    code: string;
    clientId: string;
    verifier: string;
    redirectUri: string;
  },
  fetchImpl: PlanFetch,
): Promise<PlanTokenSet> {
  return tokenRequest(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: options.clientId,
      code: options.code,
      code_verifier: options.verifier,
      redirect_uri: options.redirectUri,
      resource: PLAN_RESOURCE,
    }),
    fetchImpl,
  );
}

export function refreshPlanTokens(
  options: { clientId: string; refreshToken: string },
  fetchImpl: PlanFetch,
): Promise<PlanTokenSet> {
  return tokenRequest(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: options.clientId,
      refresh_token: options.refreshToken,
      resource: PLAN_RESOURCE,
    }),
    fetchImpl,
  );
}

export type PlanDiscovery = {
  issuer: string;
  jwksUri: string;
  revocationEndpoint: string;
};

export async function fetchPlanDiscovery(
  fetchImpl: PlanFetch,
): Promise<PlanDiscovery> {
  let response: Response;
  try {
    response = await fetchImpl(PLAN_DISCOVERY_URL, {
      signal: planNetworkSignal(),
    });
  } catch {
    throw new PlanConnectionError(
      "temporarily_unavailable",
      "ChatGPT plan discovery could not be reached.",
      "temporarily_unavailable",
    );
  }
  if (!response.ok) {
    throw new PlanConnectionError(
      "temporarily_unavailable",
      "ChatGPT plan discovery was unavailable.",
      "temporarily_unavailable",
    );
  }
  const payload: unknown = await response.json().catch(() => null);
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  if (
    typeof record.issuer !== "string" ||
    typeof record.jwks_uri !== "string" ||
    typeof record.revocation_endpoint !== "string"
  ) {
    throw new PlanConnectionError(
      "invalid_response",
      "ChatGPT plan discovery response was incomplete.",
      "unknown",
    );
  }
  return {
    issuer: record.issuer,
    jwksUri: record.jwks_uri,
    revocationEndpoint: record.revocation_endpoint,
  };
}

/**
 * Verify an ID token: RS256 signature against the published JWKS, issuer,
 * audience, expiry and nonce. Returns only the validated subject; error
 * messages stay generic so token material never reaches logs.
 */
export async function verifyPlanIdToken(
  idToken: string,
  options: { audience: string; nonce: string; issuer: string; jwksUri: string },
  fetchImpl: PlanFetch,
): Promise<{ subject: string }> {
  const invalid = () =>
    new PlanConnectionError(
      "invalid_id_token",
      "ChatGPT did not return a verifiable identity. Please try signing in again.",
      "sign_in_required",
    );
  const parts = idToken.split(".");
  if (parts.length !== 3) throw invalid();
  const [headerPart, payloadPart, signaturePart] = parts as [
    string,
    string,
    string,
  ];
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(
      Buffer.from(headerPart, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    claims = JSON.parse(
      Buffer.from(payloadPart, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
  } catch {
    throw invalid();
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw invalid();
  let jwksResponse: Response;
  try {
    jwksResponse = await fetchImpl(options.jwksUri, {
      signal: planNetworkSignal(),
    });
  } catch {
    throw new PlanConnectionError(
      "temporarily_unavailable",
      "ChatGPT signing keys could not be loaded.",
      "temporarily_unavailable",
    );
  }
  if (!jwksResponse.ok) throw invalid();
  const jwks: unknown = await jwksResponse.json().catch(() => null);
  const keys =
    jwks && typeof jwks === "object" && !Array.isArray(jwks)
      ? (jwks as Record<string, unknown>).keys
      : null;
  const jwk: unknown = Array.isArray(keys)
    ? keys.find(
        (key: unknown) =>
          key &&
          typeof key === "object" &&
          (key as Record<string, unknown>).kid === header.kid &&
          (key as Record<string, unknown>)?.kty === "RSA",
      )
    : undefined;
  if (!jwk || typeof jwk !== "object") throw invalid();
  let signatureValid: boolean;
  try {
    const publicKey = createPublicKey({
      key: jwk as JsonWebKey,
      format: "jwk",
    });
    signatureValid = verify(
      "RSA-SHA256",
      Buffer.from(`${headerPart}.${payloadPart}`),
      publicKey,
      Buffer.from(signaturePart, "base64url"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) throw invalid();
  const audience = claims.aud;
  const audienceOk =
    audience === options.audience ||
    (Array.isArray(audience) && audience.includes(options.audience));
  const exp = typeof claims.exp === "number" ? claims.exp * 1000 : Number.NaN;
  if (
    claims.iss !== options.issuer ||
    !audienceOk ||
    !Number.isFinite(exp) ||
    exp <= Date.now() ||
    claims.nonce !== options.nonce ||
    typeof claims.sub !== "string" ||
    claims.sub.length === 0
  ) {
    throw invalid();
  }
  return { subject: claims.sub };
}

/** Build the stored profile from a verified token set. Called only after ID-token verification. */
export function planProfileFromTokenSet(
  tokenSet: PlanTokenSet,
  identity: { clientId: string; subject: string; issuer: string },
  now: Date = new Date(),
): PlanProfile {
  return {
    clientId: identity.clientId,
    subject: identity.subject,
    issuer: identity.issuer,
    idToken: tokenSet.idToken,
    accessToken: tokenSet.accessToken,
    refreshToken: tokenSet.refreshToken,
    scopes: tokenSet.scopes,
    expiresAt: tokenSet.expiresAt,
    savedAt: now.toISOString(),
  };
}

/** Revoke the renewable session. Empty HTTP 200 (even for an invalid token) confirms. */
export async function revokePlanSession(
  profile: Pick<PlanProfile, "clientId" | "refreshToken">,
  options: { revocationEndpoint: string },
  fetchImpl: PlanFetch,
): Promise<boolean> {
  if (!profile.refreshToken) return true;
  try {
    const response = await fetchImpl(options.revocationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: profile.refreshToken,
        token_type_hint: "refresh_token",
        client_id: profile.clientId,
      }).toString(),
      signal: planNetworkSignal(),
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

const PLAN_LOCK_TIMEOUT_MS = 20_000;

/**
 * Kernel advisory-lock helper. A short-lived Python process holds an
 * flock(2) exclusive lock on the store's `.lock` anchor file for the
 * whole critical section: the kernel grants it to exactly one holder,
 * queues waiters in order, and releases it automatically when the
 * holder process dies. No waiter performs stale detection or
 * reclamation, and the anchor file is never deleted or renamed (its
 * identity is the lock), so a paused process cannot be displaced by a
 * resumed reclaimer and a successor's lock can never be moved. The
 * holder releases by closing the helper's stdin; if the owning Node
 * process dies, the pipe closes and the helper exits, releasing the
 * lock. Credential renames are performed by the helper itself via a
 * line protocol over stdin/stdout, so a commit is linearized under
 * the kernel lock: it lands while this holder owns the lock or not
 * at all — a helper killed mid-commit cannot leave a half-fenced
 * rename behind. Unix-only (fcntl); fails closed elsewhere.
 */
const PLAN_LOCK_HELPER_SCRIPT = `
import fcntl, json, os, sys
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
sys.stdout.write("LOCKED\\n")
sys.stdout.flush()
try:
    while True:
        raw = sys.stdin.buffer.readline()
        if not raw:
            break
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        if req.get("op") == "commit":
            ok = True
            try:
                os.rename(req["tmp"], req["target"])
            except OSError:
                ok = False
            sys.stdout.write(json.dumps({"id": req.get("id"), "ok": ok}) + "\\n")
            sys.stdout.flush()
finally:
    fcntl.flock(fd, fcntl.LOCK_UN)
    os.close(fd)
`;

export type PlanConnectionLock = {
  /**
   * Whether this holder still owns the lock (its kernel-lock helper is
   * alive).
   */
  stillOwns(): Promise<boolean>;
  /**
   * Atomically rename a prepared temp file into place *in the helper
   * process that owns the kernel lock*. The rename is linearized
   * under the lock: if the helper dies before renaming, nothing is
   * committed; if it renames, that happened while this holder owned
   * the lock, before any successor could acquire it.
   */
  commit: PlanCommit;
  /** PID of the lock-helper process (diagnostics and tests). */
  pid: number;
};

export type PlanConnectionLockOptions = {
  timeoutMs?: number;
};

export async function withPlanConnectionLock<T>(
  dir: string,
  fn: (lock: PlanConnectionLock) => Promise<T>,
  options: PlanConnectionLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? PLAN_LOCK_TIMEOUT_MS;
  const busyError = () =>
    new PlanConnectionError(
      "temporarily_unavailable",
      "ChatGPT plan store is busy. Please try again.",
      "temporarily_unavailable",
    );
  if (process.platform === "win32") throw busyError();
  await ensurePlanStore(dir);
  const lockPath = join(dir, ".lock");
  const child = spawn(
    "python3",
    ["-I", "-c", PLAN_LOCK_HELPER_SCRIPT, lockPath],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stderr?.resume();
  child.stdin?.on("error", () => undefined);
  let exited = false;
  let spawnFailed = false;
  const pendingCommits = new Map<number, (ok: boolean) => void>();
  let nextCommitId = 1;
  let stdoutBuffer = "";
  let resolveLocked: (locked: boolean) => void = () => undefined;
  const lockedPromise = new Promise<boolean>((resolve) => {
    resolveLocked = resolve;
  });
  const failPendingCommits = () => {
    for (const done of pendingCommits.values()) done(false);
    pendingCommits.clear();
  };
  const exitPromise = new Promise<void>((resolve) => {
    child.once("exit", () => {
      exited = true;
      failPendingCommits();
      resolveLocked(false);
      resolve();
    });
    child.once("error", () => {
      spawnFailed = true;
      exited = true;
      failPendingCommits();
      resolveLocked(false);
      resolve();
    });
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString();
    let newline = stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line === "LOCKED") {
        resolveLocked(true);
      } else if (line.length > 0) {
        try {
          const message: unknown = JSON.parse(line);
          if (
            message &&
            typeof message === "object" &&
            !Array.isArray(message)
          ) {
            const record = message as Record<string, unknown>;
            const done =
              typeof record.id === "number"
                ? pendingCommits.get(record.id)
                : undefined;
            if (done && typeof record.id === "number") {
              pendingCommits.delete(record.id);
              done(record.ok === true);
            }
          }
        } catch {
          // Ignore malformed helper output lines.
        }
      }
      newline = stdoutBuffer.indexOf("\n");
    }
  });
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
    });
  const locked = await Promise.race([
    lockedPromise,
    sleep(timeoutMs).then(() => false),
  ]);
  if (!locked) {
    child.kill("SIGTERM");
    await Promise.race([exitPromise, sleep(250)]);
    if (!exited) child.kill("SIGKILL");
    throw spawnFailed
      ? new PlanConnectionError(
          "temporarily_unavailable",
          "ChatGPT plan store lock helper is unavailable.",
          "temporarily_unavailable",
        )
      : busyError();
  }
  const stillOwns = (): Promise<boolean> =>
    Promise.resolve(!exited && !spawnFailed);
  const commit: PlanCommit = (tmpPath, targetPath) => {
    if (exited || spawnFailed) return Promise.resolve(false);
    const id = nextCommitId++;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        pendingCommits.delete(id);
        resolve(false);
      }, 10_000);
      timer.unref();
      pendingCommits.set(id, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      child.stdin?.write(
        `${JSON.stringify({ op: "commit", id, tmp: tmpPath, target: targetPath })}\n`,
        (error) => {
          if (error) {
            pendingCommits.delete(id);
            clearTimeout(timer);
            resolve(false);
          }
        },
      );
    });
  };
  try {
    return await fn({ stillOwns, commit, pid: child.pid ?? 0 });
  } finally {
    if (!exited) {
      child.stdin?.end();
      await Promise.race([exitPromise, sleep(1_000)]);
      if (!exited) {
        child.kill("SIGKILL");
        await Promise.race([exitPromise, sleep(250)]);
      }
    }
  }
}

/**
 * Worker-observed provider health, published by the worker into the plan
 * store so Settings can show the same billing state the worker acts on.
 * The snapshot is bound to
 * the credential key of the session it was observed under: a sign-out
 * or replacement session never inherits another session's health.
 * Contains no credentials.
 */
export const planHealthSnapshotSchema = z.strictObject({
  credentialKey: z.string().min(1),
  health: providerHealthSchema,
});
export type PlanHealthSnapshot = z.infer<typeof planHealthSnapshotSchema>;

export async function savePlanHealthSnapshot(
  dir: string,
  health: ProviderHealth,
  credentialKey: string,
): Promise<void> {
  await ensurePlanStore(dir);
  await writePrivateJson(
    join(dir, "provider-health.json"),
    planHealthSnapshotSchema.parse({ credentialKey, health }),
  );
}

export async function loadPlanHealthSnapshot(
  dir: string,
): Promise<PlanHealthSnapshot | null> {
  try {
    const parsed = planHealthSnapshotSchema.safeParse(
      JSON.parse(
        await readFile(join(dir, "provider-health.json"), "utf8"),
      ) as unknown,
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function clearPlanHealthSnapshot(dir: string): Promise<void> {
  await rm(join(dir, "provider-health.json"), { force: true }).catch(
    () => undefined,
  );
}

export type PlanAccessResult =
  | {
      status: "ready";
      accessToken: string;
      credentialKey: string;
      classification: PlanConnectionClassification;
    }
  | {
      status: "unavailable";
      credentialKey: string;
      classification: PlanConnectionClassification;
    };

// One refresher per store directory inside this process; the store lock
// additionally serializes against the web process (the web app
// never refreshes).
const refreshChains = new Map<string, Promise<PlanAccessResult>>();

function planResultForProfile(
  profile: PlanProfile | null,
  nowMs: number,
): PlanAccessResult {
  const classification = classifyPlanProfile(profile, nowMs);
  const credentialKey = planCredentialKey(profile);
  return classification.state === "ready" && profile?.accessToken
    ? {
        status: "ready",
        accessToken: profile.accessToken,
        credentialKey,
        classification,
      }
    : { status: "unavailable", credentialKey, classification };
}

async function resolvePlanAccessToken(
  dir: string,
  fetchImpl: PlanFetch,
  nowMs: number,
): Promise<PlanAccessResult> {
  const profile = activePlanProfile(await loadPlanProfiles(dir));
  const classification = classifyPlanProfile(profile, nowMs);
  if (classification.state !== "refreshable" || !profile?.refreshToken) {
    return planResultForProfile(profile, nowMs);
  }
  // Refresh under the cross-process store lock: reload first, act only on
  // the session that is still current, and commit only if it still is.
  let locked: PlanAccessResult;
  try {
    locked = await withPlanConnectionLock(dir, async (lock) => {
      const current = activePlanProfile(await loadPlanProfiles(dir));
      const currentClassification = classifyPlanProfile(current, nowMs);
      if (
        currentClassification.state !== "refreshable" ||
        !current?.refreshToken
      ) {
        return planResultForProfile(current, nowMs);
      }
      const attemptedRefreshToken = current.refreshToken;
      let tokenSet: PlanTokenSet;
      try {
        tokenSet = await refreshPlanTokens(
          { clientId: current.clientId, refreshToken: attemptedRefreshToken },
          fetchImpl,
        );
      } catch (cause) {
        if (cause instanceof PlanConnectionError) {
          if (isTerminalRefreshError(cause.providerError)) {
            // Confirmed terminal failure: clear only the session that failed.
            const latest = activePlanProfile(await loadPlanProfiles(dir));
            if (
              latest?.clientId !== current.clientId ||
              latest.refreshToken !== attemptedRefreshToken
            ) {
              return planResultForProfile(latest, nowMs);
            }
            await clearPlanTokens(
              dir,
              current.clientId,
              new Date(nowMs),
              lock.commit,
            ).catch(() => undefined);
            return planResultForProfile(
              activePlanProfile(await loadPlanProfiles(dir)),
              nowMs,
            );
          }
          return {
            status: "unavailable",
            credentialKey: planCredentialKey(current),
            classification: {
              ...currentClassification,
              billingStatus: cause.billingStatus,
            },
          };
        }
        return {
          status: "unavailable",
          credentialKey: planCredentialKey(current),
          classification: {
            ...currentClassification,
            billingStatus: "temporarily_unavailable",
          },
        };
      }
      const latest = activePlanProfile(await loadPlanProfiles(dir));
      if (
        latest?.clientId !== current.clientId ||
        latest.refreshToken !== attemptedRefreshToken
      ) {
        // The session was replaced or signed out while refreshing; never
        // resurrect stale credentials over the current record. The save
        // below commits through the lock helper itself, so it cannot
        // land after this holder loses the lock.
        return planResultForProfile(latest, nowMs);
      }
      const rotated: PlanProfile = {
        ...current,
        accessToken: tokenSet.accessToken,
        refreshToken: tokenSet.refreshToken ?? attemptedRefreshToken,
        idToken: tokenSet.idToken ?? current.idToken,
        scopes: tokenSet.scopes,
        expiresAt: tokenSet.expiresAt,
        savedAt: new Date(nowMs).toISOString(),
      };
      await savePlanProfile(dir, rotated, lock.commit);
      const rotatedClassification = classifyPlanProfile(rotated, nowMs);
      if (rotatedClassification.state !== "ready" || !rotated.accessToken) {
        // A refresh that drops plan permission must not reach App Server.
        return {
          status: "unavailable",
          credentialKey: planCredentialKey(rotated),
          classification: rotatedClassification,
        };
      }
      return {
        status: "ready",
        accessToken: rotated.accessToken,
        credentialKey: planCredentialKey(rotated),
        classification: rotatedClassification,
      };
    });
  } catch {
    // Lock contention timeout: fail closed without spawning.
    return {
      status: "unavailable",
      credentialKey: planCredentialKey(profile),
      classification: {
        ...classification,
        billingStatus: "temporarily_unavailable",
      },
    };
  }
  return locked;
}

/**
 * Resolve a usable plan access token, refreshing near expiry when needed.
 * Serialized per store directory. Never throws for connection states; the
 * caller maps the classification to provider health or a refused turn.
 */
export function ensurePlanAccessToken(
  dir: string,
  options: { fetchImpl?: PlanFetch; nowMs?: number } = {},
): Promise<PlanAccessResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? Date.now();
  const previous =
    refreshChains.get(dir) ?? Promise.resolve<PlanAccessResult | null>(null);
  const next = previous
    .catch(() => null)
    .then(() => resolvePlanAccessToken(dir, fetchImpl, nowMs))
    .finally(() => {
      if (refreshChains.get(dir) === next) refreshChains.delete(dir);
    });
  refreshChains.set(dir, next);
  return next;
}
