import { opaqueTokenPattern, sessionLifetimeSeconds } from "./owner-store.js";

export const loopbackHost = "127.0.0.1";
export const runtimeWebPath = "/api/runtime-identity";

export function localWebConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const port = env.FOUNDEROS_WEB_PORT || "3000";
  if (
    !/^[1-9]\d{3,4}$/.test(port) ||
    Number(port) < 1024 ||
    Number(port) > 65535
  ) {
    throw new Error(
      "FOUNDEROS_WEB_PORT must be an integer from 1024 to 65535.",
    );
  }
  const host = `${loopbackHost}:${port}`;
  return {
    port,
    host,
    origin: `http://${host}`,
    cookieName: `founderos_session_${port}`,
    runtimeId: env.FOUNDEROS_RUNTIME_WEB_ID,
  };
}

export type LocalWebConfig = ReturnType<typeof localWebConfig>;

/** A title or a successful HTTP status alone cannot identify this checkout. */
export async function probeRuntimeWeb(
  web: LocalWebConfig,
  fetchImpl: typeof fetch = fetch,
) {
  try {
    const response = await fetchImpl(`${web.origin}${runtimeWebPath}`, {
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    return response.ok &&
      web.runtimeId &&
      response.headers.get("X-FounderOS-Runtime") === web.runtimeId
      ? "owned"
      : "other";
  } catch {
    return "unavailable";
  }
}

/** Apply before reading the session, parsing the request or performing side effects. */
export function isLocalRequest(
  headers: Headers,
  config: LocalWebConfig,
  requiredHeader?: string,
) {
  if (headers.get("host") !== config.host) return false;
  const fetchSite = headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none")
    return false;
  const origin = headers.get("origin");
  if (origin !== null && origin !== config.origin) return false;
  return (
    !requiredHeader ||
    (origin === config.origin && headers.get(requiredHeader) === "1")
  );
}

export function readSessionCookie(
  headers: Headers,
  { cookieName }: LocalWebConfig,
) {
  const cookies = (headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim());
  const matching = cookies.filter((part) => part.startsWith(`${cookieName}=`));
  const token =
    matching.length === 1
      ? matching[0]?.slice(cookieName.length + 1)
      : undefined;
  return token && opaqueTokenPattern.test(token) ? token : null;
}

export function sessionCookie(
  { cookieName }: LocalWebConfig,
  token: string | null,
) {
  const maxAge = token === null ? 0 : sessionLifetimeSeconds;
  return `${cookieName}=${token ?? ""}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}
