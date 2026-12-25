import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Gives every page a Content-Security-Policy. Next puts the nonce it finds in
 * the request's policy on its own scripts, so an injected script does not run,
 * and the page can send nothing to another origin by itself.
 */
export function proxy(request: NextRequest) {
  const nonce = randomBytes(16).toString("base64");
  // React's development build reconstructs server errors with `eval`.
  const development =
    process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
  const policy = [
    "default-src 'self'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'${development}`,
    // Table cells are aligned with a style attribute, which takes no nonce.
    "style-src 'self' 'unsafe-inline'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  const headers = new Headers(request.headers);
  headers.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

// Pages only: API routes return no page, and reading their bodies here would
// copy large uploads.
export const config = { matcher: "/((?!api/|_next/).*)" };
