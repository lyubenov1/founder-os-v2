import {
  assertWorkspaceLocation,
  readWorkspaceManifest,
  resolveWorkspaceDir,
} from "@founderos/core/workspace-location";

/** The validated workspace, or null when it is missing or invalid. */
export async function webWorkspace() {
  const checkout = process.env.FOUNDEROS_CHECKOUT_DIR;
  if (!checkout) return null;
  try {
    const location = { checkout };
    const { workspace } = await assertWorkspaceLocation(
      resolveWorkspaceDir(process.env, location),
      location,
    );
    const manifest = await readWorkspaceManifest(workspace);
    return { id: manifest.workspaceId, dir: workspace };
  } catch {
    return null;
  }
}
