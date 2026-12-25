import { causeCode } from "@founderos/agents";

/** The method and the start of the path: any ID or value comes after it. */
function routeOf(request: Request) {
  const { pathname } = new URL(request.url);
  return `${request.method} ${pathname.split("/", 3).join("/")}`;
}

/**
 * One server log line for an unexpected failure: what failed and the cause's
 * code or class. The answer to the browser stays without a cause.
 */
export function logFailure(what: Request | string, error: unknown) {
  console.error(
    `FounderOS web: ${what instanceof Request ? routeOf(what) : what} failed: ${causeCode(error)}`,
  );
}
