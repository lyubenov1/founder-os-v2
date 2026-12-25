import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { errorCode, KnowledgeError } from "./errors.js";

export type Scope = { kind: "owner" } | { kind: "project"; projectId: string };

export const OWNER_PROFILE_PATH = "brain/founder.md";
export const PROJECT_FOLDERS = [
  "brain",
  "knowledge",
  "inbox",
  "artifacts",
] as const;
/** Editable files the app knows about, relative to the project folder. */
export const PROJECT_KNOWN_FILES = [
  "brain/strategy.md",
  "brain/configuration.md",
] as const;

export const MAX_NAME_BYTES = 255;
export const MAX_PATH_BYTES = 1024;
export const MAX_DEPTH = 12;

const PROJECT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Names that differ only by case or Unicode normalization share a key. */
export function foldName(name: string) {
  return name.normalize("NFC").toUpperCase().toLowerCase();
}

export function sameScope(a: Scope, b: Scope) {
  return a.kind === "owner"
    ? b.kind === "owner"
    : b.kind === "project" && a.projectId === b.projectId;
}

/**
 * The components of a safe relative POSIX path to a Markdown file. Hidden
 * names, which include `.`, `..` and `.founderos`, are refused.
 */
export function parsePath(path: string) {
  const parts = path.split("/");
  const safe =
    Buffer.byteLength(path) <= MAX_PATH_BYTES &&
    parts.length <= MAX_DEPTH &&
    path.endsWith(".md") &&
    parts.every(
      (part) =>
        part !== "" &&
        !part.startsWith(".") &&
        !/[\p{Cc}\p{Cs}\\]/u.test(part) &&
        Buffer.byteLength(part) <= MAX_NAME_BYTES,
    );
  if (!safe) {
    throw new KnowledgeError(
      "invalid_path",
      "Use a relative path to a visible .md file, without empty, hidden or `..` segments, backslashes or control characters.",
    );
  }
  return parts;
}

/** The scope comes from the location alone. */
export function classifyPath(relativePath: string): Scope | "unassigned" {
  try {
    parsePath(relativePath);
  } catch {
    return "unassigned";
  }
  if (relativePath === OWNER_PROFILE_PATH) return { kind: "owner" };
  const [top, projectId, folder, ...rest] = relativePath.split("/");
  if (
    top === "projects" &&
    projectId !== undefined &&
    PROJECT_ID.test(projectId) &&
    (PROJECT_FOLDERS as readonly string[]).includes(folder ?? "") &&
    rest.length > 0
  ) {
    return { kind: "project", projectId };
  }
  return "unassigned";
}

export function projectDir(projectId: string) {
  if (!PROJECT_ID.test(projectId)) {
    throw new KnowledgeError(
      "invalid_path",
      "A project ID must be a lowercase UUID.",
    );
  }
  return `projects/${projectId}`;
}

/** Refuses a name that exists with a different spelling. */
export async function assertSpelling(parent: string, name: string) {
  const clashes = (await readdir(parent)).filter(
    (entry) => entry !== name && foldName(entry) === foldName(name),
  );
  if (clashes.length > 0) {
    throw new KnowledgeError(
      "unsafe_file",
      `${name} exists with a different spelling.`,
    );
  }
}

/** Creates one folder, or accepts a real folder spelled exactly like it. */
export async function ensureFolder(parent: string, name: string) {
  const path = join(parent, name);
  await assertSpelling(parent, name);
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  if (!(await lstat(path)).isDirectory()) {
    throw new KnowledgeError(
      "unsafe_file",
      `${name} must be a folder, not a file or link.`,
    );
  }
  return path;
}

export async function ensureProjectFolders(root: string, projectId: string) {
  projectDir(projectId);
  const projects = await ensureFolder(root, "projects");
  const project = await ensureFolder(projects, projectId);
  for (const folder of PROJECT_FOLDERS) await ensureFolder(project, folder);
}
