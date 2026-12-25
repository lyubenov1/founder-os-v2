import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";
import { ensureProjectFolders, type Scope } from "./scope.js";

export const PROJECT = "11111111-1111-4111-8111-111111111111";
export const OTHER = "22222222-2222-4222-8222-222222222222";
export const scope: Scope = { kind: "project", projectId: PROJECT };
export const base = `projects/${PROJECT}`;

const created: string[] = [];
afterEach(async () => {
  for (const dir of created.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

export async function tempFolder() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "knowledge-")));
  created.push(dir);
  return dir;
}

export async function workspace(parent?: string) {
  const root = parent ?? (await tempFolder());
  await mkdir(join(root, "brain"), { recursive: true });
  await ensureProjectFolders(root, PROJECT);
  return root;
}

export async function put(
  root: string,
  path: string,
  content: string | Buffer,
) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}
