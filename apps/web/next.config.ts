import type { NextConfig } from "next";
import { resolve } from "node:path";

// Next loads this server-side from the app directory, even with next start <directory>.
process.env.FOUNDEROS_CHECKOUT_DIR = resolve(__dirname, "../..");

const config: NextConfig = {
  poweredByHeader: false,
  // Next.js 16.5 otherwise writes apps/web/AGENTS.md during `next dev`, leaving a
  // fresh checkout dirty, and checks for upgrade advisories on each start.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // The development server does not log the address of the sign-in callback. Its
  // `code` parameter is matched too: the path can be spelled in other ways.
  logging: {
    incomingRequests: { ignore: [/codex-plan\/callback/i, /[?&]code=/i] },
  },
  // Pages get their policy in proxy.ts. Nothing under these paths is a page, but
  // Next answers an unknown one with its HTML not-found page.
  headers: () =>
    Promise.resolve(
      ["/api/:path*", "/_next/:path*"].map((source) => ({
        source,
        headers: [
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          },
        ],
      })),
    ),
  // These Node packages use the filesystem and a native PostgreSQL connection.
  serverExternalPackages: [
    "@founderos/agents",
    "@founderos/core",
    "@founderos/database",
    "@founderos/knowledge",
    "@founderos/security",
    "@founderos/worker",
  ],
};

export default config;
