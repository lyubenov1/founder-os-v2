import { randomUUID } from "node:crypto";
import { link, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkoutRoot as repoRoot } from "@founderos/database/runtime";

export { repoRoot };

export class UsageError extends Error {
  override readonly name = "UsageError";
}

/** Quote only syntax both .env parsers agree on. */
export function quoteEnvValue(value: string) {
  if (/["'`\\$\n\r]/.test(value)) {
    throw new UsageError(
      "The value cannot contain quotes, backslashes, dollar signs or line breaks.",
    );
  }
  return /^[\w./:@+-]+$/.test(value) ? value : `"${value}"`;
}

/** Preserve an existing .env, including if setup is started concurrently. */
export async function ensureEnvFile(workspace?: string, root = repoRoot) {
  const temporary = join(root, `.env.${randomUUID()}.tmp`);
  await writeFile(
    temporary,
    `# Optional local Markdown workspace.\nFOUNDEROS_WORKSPACE_DIR=${workspace ? quoteEnvValue(workspace) : ""}\n`,
    {
      flag: "wx",
      mode: 0o600,
    },
  );
  try {
    await link(temporary, join(root, ".env"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temporary);
  }
}
