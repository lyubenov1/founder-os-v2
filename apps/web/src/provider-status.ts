import {
  activePlanProfile,
  CHATGPT_USAGE_SETTINGS_URL,
  classifyPlanProfile,
  CONTRACT_VERSION,
  loadPlanHealthSnapshot,
  loadPlanProfiles,
  planCredentialKey,
  planStoreDirFromEnv,
  providerDeclarationSchema,
  providerDeclarations,
  providerHealthSchema,
  type PlanConnectionClassification,
  type ProviderHealth,
} from "@founderos/providers";
import { z } from "zod";

export const providerStatusSchema = z.strictObject({
  providers: z.array(
    z.strictObject({
      declaration: providerDeclarationSchema,
      health: providerHealthSchema,
    }),
  ),
});

export function providerStatusLabel(status: string) {
  return (status.charAt(0).toUpperCase() + status.slice(1)).replaceAll(
    "_",
    " ",
  );
}

type ProviderStatus = z.infer<typeof providerStatusSchema>;

const HEALTH_SNAPSHOT_MAX_AGE_MS = 5 * 60_000;

function synthesizedPlanHealth(
  classification: PlanConnectionClassification,
): ProviderHealth {
  return {
    contractVersion: CONTRACT_VERSION,
    providerId: "codex-app-server",
    status: "degraded",
    checkedAt: new Date().toISOString(),
    runtimeVersion: null,
    auth: {
      status:
        classification.state === "consent_required"
          ? "signed_in"
          : "signed_out",
      method: "chatgpt",
    },
    billing: {
      mode: "plan",
      status: classification.billingStatus,
      resetsAt: null,
      usageSettingsUrl: CHATGPT_USAGE_SETTINGS_URL,
    },
    message:
      classification.state === "consent_required"
        ? "Signed in without ChatGPT plan usage permission. Enable plan usage in Settings."
        : "No active ChatGPT plan connection. Sign in from Settings.",
  };
}

/**
 * Status with the worker's own observed Codex health overlaid when the
 * worker has published a fresh snapshot for the *current* credential
 * session into the plan store. A snapshot from a signed
 * -out or replaced session is never shown: cleared and consent-missing
 * sessions report their billing state immediately from the store, and
 * until the worker verifies a ready session the static snapshot stands.
 */
async function readProviderStatusWithHealth(
  planDir: string | null,
): Promise<ProviderStatus> {
  const base = readProviderStatus();
  if (!planDir) return base;
  const profile = activePlanProfile(await loadPlanProfiles(planDir));
  const classification = classifyPlanProfile(profile);
  const overlay = (health: ProviderHealth): ProviderStatus =>
    providerStatusSchema.parse({
      providers: base.providers.map((entry) =>
        entry.declaration.providerId === "codex-app-server"
          ? { ...entry, health }
          : entry,
      ),
    });
  const snapshot = await loadPlanHealthSnapshot(planDir);
  if (snapshot && snapshot.credentialKey === planCredentialKey(profile)) {
    const ageMs = Date.now() - Date.parse(snapshot.health.checkedAt);
    if (
      Number.isFinite(ageMs) &&
      ageMs >= -60_000 &&
      ageMs <= HEALTH_SNAPSHOT_MAX_AGE_MS
    ) {
      return overlay(snapshot.health);
    }
  }
  if (
    classification.state === "missing" ||
    classification.state === "signed_out" ||
    classification.state === "consent_required"
  ) {
    return overlay(synthesizedPlanHealth(classification));
  }
  return base;
}

export function readProviderStatusForEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProviderStatus> {
  let planDir: string | null;
  try {
    planDir = planStoreDirFromEnv(env);
  } catch {
    planDir = null;
  }
  return readProviderStatusWithHealth(planDir);
}

/** Status comes only from checked-in evidence. No adapter or credentials are read. */
export function readProviderStatus() {
  // This is the snapshot time. Runtime verification is tracked by the declaration.
  const checkedAt = new Date().toISOString();
  return providerStatusSchema.parse({
    providers: providerDeclarations.map((declaration) => ({
      declaration,
      health: {
        contractVersion: declaration.contractVersion,
        providerId: declaration.providerId,
        status: "not_configured",
        checkedAt,
        runtimeVersion: null,
        auth: { status: "unknown", method: null },
        billing: {
          mode: null,
          status: "not_configured",
          resetsAt: null,
          usageSettingsUrl: null,
        },
        message:
          "No provider is configured, so no runtime check was performed.",
      },
    })),
  });
}
