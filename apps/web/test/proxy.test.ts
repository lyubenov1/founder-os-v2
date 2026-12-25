import { NextRequest } from "next/server";
import { expect, it } from "vitest";
import { config, proxy } from "../proxy";

const policyOf = () =>
  proxy(new NextRequest("http://127.0.0.1:3000/")).headers.get(
    "content-security-policy",
  )!;

it("gives each page its own script nonce and no other way to run scripts", () => {
  const [first, second] = [policyOf(), policyOf()];
  expect(first).not.toBe(second);
  const scripts = /script-src ([^;]*)/.exec(first)![1]!;
  expect(scripts).toMatch(/^'nonce-[A-Za-z0-9+/]{22}==' 'strict-dynamic'$/);
  for (const rule of [
    "default-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ])
    expect(first).toContain(rule);
});

it("covers pages and leaves API requests alone", () => {
  const matcher = new RegExp(`^${config.matcher}$`);
  for (const path of ["/", "/documents", "/runs/1", "/api-notes"])
    expect(matcher.test(path), path).toBe(true);
  for (const path of ["/api/documents", "/_next/static/a.js"])
    expect(matcher.test(path), path).toBe(false);
});
