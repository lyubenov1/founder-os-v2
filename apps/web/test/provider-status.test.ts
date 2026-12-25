import { providerDeclarations } from "@founderos/providers";
import { expect, it } from "vitest";
import {
  providerStatusSchema,
  readProviderStatusForEnv,
} from "../src/provider-status";

it("returns only recorded declarations and no credential with no provider configured", async () => {
  const credential = "synthetic-provider-credential";
  const status = await readProviderStatusForEnv({
    NODE_ENV: "test",
    OPENAI_API_KEY: credential,
  });
  expect(JSON.stringify(status)).not.toContain(credential);
  const { providers } = providerStatusSchema.parse(status);
  expect(providers.map(({ declaration }) => declaration)).toEqual(
    providerDeclarations,
  );
  for (const { health, declaration } of providers) {
    expect(health).toMatchObject({
      providerId: declaration.providerId,
      status: "not_configured",
      message: "No provider is configured, so no runtime check was performed.",
      runtimeVersion: null,
      auth: { status: "unknown", method: null },
      billing: {
        mode: null,
        status: "not_configured",
        resetsAt: null,
        usageSettingsUrl: null,
      },
    });
  }
});
