import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { decodeUtf8 } from "./documents.js";
import { errorCode, KnowledgeError } from "./errors.js";
import { assertStorableTitle, parseFrontMatter } from "./front-matter.js";
import {
  listFolder,
  namesForOneScan,
  readResolved,
  resolvePath,
  revisionOf,
} from "./paths.js";
import {
  classifyPath,
  foldName,
  MAX_DEPTH,
  OWNER_PROFILE_PATH,
  PROJECT_FOLDERS,
  projectDir,
  type Scope,
} from "./scope.js";

export const MAX_SCAN_ENTRIES = 10_000;

export interface ScanEntry {
  path: string;
  revision: string;
  size: number;
  id?: string;
}
export interface ScanProblem {
  path: string;
  code: string;
  message: string;
  /** The front-matter ID of a file that is otherwise left out. */
  id?: string;
}
export interface ScanResult {
  /** `null` for unassigned files. */
  scope: Scope | null;
  entries: ScanEntry[];
  problems: ScanProblem[];
  /** True when the scan stopped early, so absence proves nothing. */
  limitReached: boolean;
}

/**
 * Walks `start` folders. Unassigned files are read through the same checks as
 * scoped ones, without being given a scope.
 */
async function walk(
  root: string,
  scope: Scope | null,
  starts: string[],
  maxEntries: number,
) {
  const result: ScanResult = {
    scope,
    entries: [],
    problems: [],
    limitReached: false,
  };
  let remaining = maxEntries;
  const names = namesForOneScan();
  const problem = (path: string, code: string, message: string) =>
    result.problems.push({ path, code, message });

  async function file(path: string) {
    try {
      const resolved = scope
        ? await resolvePath(root, scope, path, names)
        : {
            path,
            full: join(root, path),
            parent: join(root, path, ".."),
            exists: true,
          };
      const bytes = await readResolved(root, resolved);
      const content = decodeUtf8(bytes);
      const parsed = parseFrontMatter(content);
      const id = parsed.ok ? parsed.frontMatter.id : undefined;
      try {
        assertStorableTitle(content);
      } catch (error) {
        if (!(error instanceof KnowledgeError)) throw error;
        // Its ID still counts, so a copy cannot pass for this document.
        result.problems.push({
          path,
          code: error.code,
          message: error.message,
          ...(id === undefined ? {} : { id }),
        });
        return;
      }
      result.entries.push({
        path,
        revision: revisionOf(bytes),
        size: bytes.length,
        ...(id === undefined ? {} : { id }),
      });
      if (!parsed.ok) problem(path, "front_matter", parsed.problem);
    } catch (error) {
      if (error instanceof KnowledgeError) {
        problem(path, error.code, error.message);
      } else {
        unreadable(path, error);
      }
    }
  }

  function unreadable(path: string, error: unknown) {
    const code = errorCode(error);
    if (code === undefined) throw error;
    problem(path, "unreadable", `Cannot be read (${code}).`);
  }

  async function visit(path: string, depth: number): Promise<void> {
    let stats;
    try {
      stats = await lstat(join(root, path));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") unreadable(path, error);
      return;
    }
    if (stats.isDirectory()) {
      if (depth >= MAX_DEPTH) {
        result.limitReached = true;
        return;
      }
      let listing;
      try {
        listing = await listFolder(join(root, path), remaining);
      } catch (error) {
        unreadable(path, error);
        return;
      }
      remaining -= listing.names.length;
      if (listing.limitReached) result.limitReached = true;
      const visible = listing.names.filter((name) => !name.startsWith("."));
      const spellings = new Map<string, number>();
      for (const name of visible) {
        const key = foldName(name);
        spellings.set(key, (spellings.get(key) ?? 0) + 1);
      }
      for (const name of visible.sort()) {
        const child = path === "" ? name : `${path}/${name}`;
        if (spellings.get(foldName(name))! > 1) {
          problem(child, "unsafe_file", "Names differ only by case or form.");
        } else if (scope || classifyPath(child) === "unassigned") {
          await visit(child, depth + 1);
        }
      }
    } else if (!stats.isFile()) {
      problem(path, "unsafe_file", "Links and special files are not allowed.");
    } else if (path.endsWith(".md")) {
      await file(path);
    }
  }

  for (const start of starts) {
    await visit(start, start === "" ? 0 : start.split("/").length);
  }
  return result;
}

/** A start folder is scanned only if no component of it is a link. */
async function realStarts(
  root: string,
  paths: string[],
  result: ScanProblem[],
) {
  const starts: string[] = [];
  for (const path of paths) {
    const parts = path.split("/");
    let usable = true;
    for (let index = 1; usable && index <= parts.length; index += 1) {
      const prefix = parts.slice(0, index).join("/");
      let stats;
      try {
        stats = await lstat(join(root, prefix));
      } catch (error) {
        const code = errorCode(error);
        // The folder above cannot be searched; the root itself must be usable.
        if (code !== "ENOENT") {
          if (code === undefined || index === 1) throw error;
          const folder = parts.slice(0, index - 1).join("/");
          if (!result.some((problem) => problem.path === folder)) {
            result.push({
              path: folder,
              code: "unreadable",
              message: `Cannot be read (${code}).`,
            });
          }
        }
      }
      usable = stats !== undefined;
      if (stats && index < parts.length && !stats.isDirectory()) {
        result.push({
          path: prefix,
          code: "unsafe_file",
          message: "A scope folder must be a real folder.",
        });
        usable = false;
      }
    }
    if (usable) starts.push(path);
  }
  return starts;
}

export async function scanScope(
  root: string,
  scope: Scope,
  { maxEntries = MAX_SCAN_ENTRIES } = {},
): Promise<ScanResult> {
  const paths =
    scope.kind === "owner"
      ? [OWNER_PROFILE_PATH]
      : PROJECT_FOLDERS.map(
          (folder) => `${projectDir(scope.projectId)}/${folder}`,
        );
  const problems: ScanProblem[] = [];
  const starts = await realStarts(root, paths, problems);
  const result = await walk(root, scope, starts, maxEntries);
  result.problems.unshift(...problems);
  return result;
}

/** Markdown files that no scope owns. `.founderos` is hidden, so never listed. */
export function scanUnassigned(
  root: string,
  { maxEntries = MAX_SCAN_ENTRIES } = {},
) {
  return walk(root, null, [""], maxEntries);
}
