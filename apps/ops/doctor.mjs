// Runs the doctor from the last build without rebuilding, so it changes no
// files and, with --json, prints nothing but the report on stdout.
import console from "node:console";
import { existsSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";

const required = [
  "./dist/cli.js",
  "../worker/dist/health.js",
  "../../packages/agents/dist/index.js",
  "../../packages/database/dist/index.js",
  "../../packages/providers/dist/index.js",
  "../../packages/security/dist/index.js",
].map((path) => new URL(path, import.meta.url));

if (required.some((url) => !existsSync(url))) {
  console.error(
    "FounderOS is not built yet. Run pnpm local:setup or pnpm build, then rerun.",
  );
  process.exitCode = 1;
} else {
  process.argv.splice(2, 0, "doctor");
  await import(required[0].href);
}
