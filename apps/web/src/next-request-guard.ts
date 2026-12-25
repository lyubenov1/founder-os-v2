import { Server, ServerResponse, type IncomingMessage } from "node:http";
import { localWebConfig } from "@founderos/security";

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
  if (!events.has(event) || allowed(args[0] as IncomingMessage)) {
    return Reflect.apply(emit, this, [event, ...args]) as boolean;
  }
  const target = args[1] as ServerResponse | { destroy(): void };
  if (target instanceof ServerResponse) {
    target.writeHead(403, { Connection: "close" }).end();
  } else target.destroy();
  return true;
} as typeof emit;
