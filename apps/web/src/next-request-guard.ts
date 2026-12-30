import { Server, ServerResponse, type IncomingMessage } from "node:http";
import { localWebConfig } from "@founderos/security";
import { signInQueryHeader } from "./sign-in-query.ts";

// Preloaded into every Next process. The app's own checks cover only its
// routes; Next answers its internal endpoints before them, and in development
// those can open a debugger or the editor. So refuse a foreign Host for every
// request, which also stops DNS rebinding, and refuse internal endpoints to
// anything but this app's own pages.
const { host } = localWebConfig();

/** Whether the address may name one of Next's internal endpoints. */
function internal(url: string) {
  try {
    // Next resolves dot segments and backslashes before it matches.
    const { pathname } = new URL(url, `http://${host}`);
    return decodeURIComponent(pathname).includes("/__nextjs");
  } catch {
    return true;
  }
}

function allowed({ headers, url = "" }: IncomingMessage) {
  if (headers.host !== host) return false;
  const site = headers["sec-fetch-site"];
  return (
    !internal(url) ||
    site === undefined ||
    site === "same-origin" ||
    site === "none"
  );
}

/**
 * Only this guard may set the header, so one that came with the request goes,
 * in every form that Node offers. Node builds the first two from the raw list
 * when they are first read, so they are read before that list changes.
 */
function dropSignInHeader(request: IncomingMessage) {
  const { headers, headersDistinct, rawHeaders } = request;
  delete headers[signInQueryHeader];
  delete headersDistinct[signInQueryHeader];
  for (let at = rawHeaders.length - 2; at >= 0; at -= 2)
    if (rawHeaders[at]!.toLowerCase() === signInQueryHeader)
      rawHeaders.splice(at, 2);
}

/**
 * Next writes the address of each request to its development log and trace
 * file. The one-time code of a sign-in must not be there, so a query that has
 * one goes on in a header, which only the callback reads.
 */
function hideSignInCode(request: IncomingMessage) {
  const { url = "" } = request;
  const at = url.indexOf("?");
  if (at < 0 || !new URLSearchParams(url.slice(at)).has("code")) return;
  request.headers[signInQueryHeader] = url.slice(at);
  request.url = url.slice(0, at);
}

const events = new Set([
  "request",
  "checkContinue",
  "checkExpectation",
  "upgrade",
  "connect",
]);
// eslint-disable-next-line @typescript-eslint/unbound-method -- called with Reflect.apply below
const emit = Server.prototype.emit;
Server.prototype.emit = function (
  this: Server,
  event: string,
  ...args: unknown[]
) {
  // Also the events that Node emits instead of "request".
  if (events.has(event)) dropSignInHeader(args[0] as IncomingMessage);
  if (!events.has(event) || allowed(args[0] as IncomingMessage)) {
    if (event === "request") hideSignInCode(args[0] as IncomingMessage);
    return Reflect.apply(emit, this, [event, ...args]) as boolean;
  }
  const target = args[1] as ServerResponse | { destroy(): void };
  if (target instanceof ServerResponse) {
    target.writeHead(403, { Connection: "close" }).end();
  } else target.destroy();
  return true;
} as typeof emit;
