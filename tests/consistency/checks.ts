// Repository consistency checks. Each check is a pure function that
// returns actionable error messages, so tests can run it on `main` and on
// planted errors alike. None of them reads the network or judges prose.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { anchors, links, repoRoot } from "./markdown.ts";

/** Read access to repository files, so planted errors can overlay the real tree. */
export type Tree = {
  kind(path: string): "file" | "dir" | null;
  read(path: string): string;
};

export const repositoryTree: Tree = {
  kind(path) {
    const full = join(repoRoot, path);
    if (!existsSync(full)) return null;
    return statSync(full).isDirectory() ? "dir" : "file";
  },
  read: (path) => readFileSync(join(repoRoot, path), "utf8"),
};

/** The real tree with some files replaced or added. */
export function overlay(base: Tree, files: Record<string, string>): Tree {
  return {
    kind: (path) =>
      path in files
        ? "file"
        : Object.keys(files).some((file) => file.startsWith(`${path}/`))
          ? "dir"
          : base.kind(path),
    read: (path) => files[path] ?? base.read(path),
  };
}

const external = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const lineAnchor = /^L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/;

/** Resolves a link target to a repository path, or explains why it can't. */
function resolveTarget(from: string, target: string) {
  const hash = target.indexOf("#");
  const rawPath = (hash < 0 ? target : target.slice(0, hash)).replace(
    /\?.*$/,
    "",
  );
  const fragment = hash < 0 ? null : target.slice(hash + 1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { error: "is not valid URL encoding" } as const;
  }
  const path =
    decoded === ""
      ? from
      : posix.normalize(
          decoded.startsWith("/")
            ? decoded.slice(1)
            : posix.join(posix.dirname(from), decoded),
        );
  if (path.startsWith("../") || path === "..") {
    return { error: "points outside the repository" } as const;
  }
  return { path: path.replace(/\/$/, "") || ".", fragment } as const;
}

/** Checks one relative link target; returns null when it resolves. */
function checkTarget(
  from: string,
  target: string,
  tree: Tree,
  anchorsOf: (path: string) => Set<string>,
): string | null {
  const resolved = resolveTarget(from, target);
  if ("error" in resolved) return `${resolved.error}.`;
  const kind = tree.kind(resolved.path);
  if (!kind) return `names ${resolved.path}, which does not exist.`;
  const { fragment } = resolved;
  if (!fragment || kind !== "file" || !resolved.path.endsWith(".md")) {
    return null;
  }
  if (lineAnchor.test(fragment)) return null;
  let anchor: string;
  try {
    anchor = decodeURIComponent(fragment);
  } catch {
    return `has the anchor #${fragment}, which is not valid URL encoding.`;
  }
  return anchorsOf(resolved.path).has(anchor)
    ? null
    : `names the anchor #${fragment}, but ${resolved.path} has no heading with that GitHub slug.`;
}

function anchorReader(tree: Tree) {
  const cache = new Map<string, Set<string>>();
  return (path: string) => {
    let found = cache.get(path);
    if (!found) {
      found = anchors(tree.read(path));
      cache.set(path, found);
    }
    return found;
  };
}

/** Relative links and heading anchors (GitHub slug rules) in Markdown files. */
export function checkLinks(files: string[], tree: Tree): string[] {
  const errors: string[] = [];
  const anchorsOf = anchorReader(tree);
  for (const file of files) {
    for (const { target, line } of links(tree.read(file))) {
      if (external.test(target)) continue;
      const error = checkTarget(file, target, tree, anchorsOf);
      if (error) errors.push(`${file}:${line}: link "${target}" ${error}`);
    }
  }
  return errors;
}

const pnpmCommands = new Set(["audit", "dlx", "exec", "install", "store"]);

/** Every `pnpm` script and script path named in Markdown code exists. */
export function checkCommands(files: string[], tree: Tree): string[] {
  const { scripts } = JSON.parse(tree.read("package.json")) as {
    scripts: Record<string, string>;
  };
  const errors: string[] = [];
  for (const file of files) {
    const code = tree.read(file).match(/```[\s\S]*?```|`[^`\n]+`/g) ?? [];
    for (const text of code) {
      for (const match of text.matchAll(
        /(?<![\w./-])pnpm (?:run )?([a-z][\w:-]*)/g,
      )) {
        const name = match[1] ?? "";
        if (!(name in scripts) && !pnpmCommands.has(name)) {
          errors.push(
            `${file}: \`pnpm ${name}\` is not a package.json script.`,
          );
        }
      }
      for (const [path] of text.matchAll(
        /(?<![\w./-])(?:apps|packages|scripts|tests)\/[\w./-]+\.(?:[cm]?[jt]s|sh|py)(?![\w.-])/g,
      )) {
        if (!path.includes("/dist/") && tree.kind(path) !== "file") {
          errors.push(`${file}: ${path} does not exist.`);
        }
      }
    }
  }
  return errors;
}
