import { createApprovalStore } from "@founderos/agents";
import type { Database } from "@founderos/database/connection";
import {
  activePlanProfile,
  ensurePlanAccessToken,
  loadPlanProfiles,
  planCredentialKey,
  savePlanHealthSnapshot,
  type CodexReadIsolation,
  type ProviderHealth,
} from "@founderos/providers";
import { createCodexAdapter } from "./adapter.js";
import type { CodexProcessConfig } from "./process.js";

/**
 * Publish one worker-observed health snapshot into the plan store so the
 * web Settings card shows the billing state the worker actually acts on.
 * Best-effort: probing errors surface
 * through the worker's own paths, never as a publishing failure.
 */
export async function publishPlanHealthSnapshot(
  provider: { health(): Promise<ProviderHealth> },
  planDir: string,
): Promise<void> {
  const keyBefore = planCredentialKey(
    activePlanProfile(await loadPlanProfiles(planDir)),
  );
  const health = await provider.health();
  const keyAfter = planCredentialKey(
    activePlanProfile(await loadPlanProfiles(planDir)),
  );
  // Never attribute one session's observed health to its replacement.
  if (keyAfter !== keyBefore) return;
  await savePlanHealthSnapshot(planDir, health, keyAfter);
}

export function createWorkerCodexProvider(
  db: Database,
  config: CodexProcessConfig & {
    billingMode: "plan" | "api";
    planDir?: string | null;
  },
  /** The recorded verification. Only tests pass another one. */
  readIsolation?: CodexReadIsolation,
) {
  const provider = createCodexAdapter({
    ...config,
    ...(readIsolation ? { readIsolation } : {}),
    // The worker is the only process that refreshes
    // plan tokens, serialized per store in @founderos/providers.
    ...(config.planDir && config.billingMode === "plan"
      ? {
          resolvePlanAccessToken: () =>
            ensurePlanAccessToken(config.planDir as string),
        }
      : {}),
    approvals: createApprovalStore(db),
  });
  if (config.planDir && config.billingMode === "plan") {
    const planDir = config.planDir;
    const publish = () =>
      publishPlanHealthSnapshot(provider, planDir).catch(() => undefined);
    void publish();
    const timer = setInterval(() => {
      void publish();
    }, 15_000);
    timer.unref();
  }
  return provider;
}
