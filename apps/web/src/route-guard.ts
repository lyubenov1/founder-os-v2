import {
  isLocalRequest,
  readSessionCookie,
  type LocalWebConfig,
  type OwnerStore,
} from "@founderos/security";
import { csrfHeader } from "./csrf";
import { logFailure } from "./log-failure";
import { readJsonBytes } from "./request-body";

/* What every owner API shares: request checks, answers and body reading. */

/** Largest request body: a 256 KiB message as JSON, with room for escaping. */
const MAX_BODY_BYTES = 1024 * 1024;

const noStore = { "Cache-Control": "no-store" };

export function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...noStore, "Content-Type": "application/json" },
  });
}

export function failure(
  status: number,
  code: string,
  extra: Record<string, unknown> = {},
) {
  return json(status, { error: { code, ...extra } });
}

type Owner = { id: number };

export async function readBody(request: Request, maxBytes = MAX_BODY_BYTES) {
  const bytes = await readJsonBytes(request, maxBytes);
  try {
    return bytes && (JSON.parse(bytes.toString("utf8")) as unknown);
  } catch {
    return undefined;
  }
}

/** The request checks and failure handling every owner API shares. */
export function createRouteGuard(
  config: LocalWebConfig,
  owners: () => Pick<OwnerStore, "getOwner">,
) {
  /** The owner, or the response that refuses the request. */
  async function authorize(
    request: Request,
    mutation: boolean,
  ): Promise<Owner | Response> {
    if (
      !isLocalRequest(
        request.headers,
        config,
        mutation ? csrfHeader : undefined,
      )
    )
      return failure(403, "request_rejected");
    const token = readSessionCookie(request.headers, config);
    const owner = token ? await owners().getOwner(token) : null;
    return owner ?? failure(401, "sign_in_required");
  }

  /** Runs a handler, turning unexpected failures into a 503 with no details. */
  function route<P extends Record<string, string>>(
    mutation: boolean,
    handler: (request: Request, owner: Owner, params: P) => Promise<Response>,
  ) {
    return async (
      request: Request,
      context: { params: Promise<P> } = { params: Promise.resolve({} as P) },
    ) => {
      try {
        const owner = await authorize(request, mutation);
        if (owner instanceof Response) return owner;
        return await handler(request, owner, await context.params);
      } catch (error) {
        logFailure(request, error);
        return failure(503, "unavailable");
      }
    };
  }

  return route;
}
