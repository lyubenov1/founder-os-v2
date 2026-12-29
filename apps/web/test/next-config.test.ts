import type { IncomingMessage } from "node:http";
import { ignoreLoggingIncomingRequests } from "next/dist/server/dev/log-requests";
import { expect, it } from "vitest";
import config from "../next.config";

it.each([
  ["/api/codex-plan/callback?code=made-up", true],
  ["/api/codex-plan/callback?error=made-up", true],
  ["/api/codex%2Dplan/callback%?code=made-up", true],
  ["/api/codex-plan/./callback?state=made-up&code=made-up", true],
  ["/api/codex-plan/landing", false],
  ["/signals?state=active", false],
])("leaves the request line of %s out: %s", (url, ignored) => {
  expect(
    ignoreLoggingIncomingRequests(
      { url } as IncomingMessage as never,
      config.logging as never,
    ),
  ).toBe(ignored);
});
