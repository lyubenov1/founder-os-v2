import { z } from "zod";

/**
 * Version of the normalized provider contract. Every persisted event and
 * declaration carries it, so a reader can reject payloads it does not know.
 * Bump it for any change that an older reader would misinterpret.
 */
export const CONTRACT_VERSION = 2;
export const contractVersionSchema = z.literal(CONTRACT_VERSION);

/** Opaque identifier: FounderOS IDs and provider-native IDs (thread, turn, request). */
export const idSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "Identifier contains unsupported characters");

/** RFC 3339 timestamp with an explicit offset. */
export const timestampSchema = z.iso.datetime({ offset: true });

export const sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "Expected a lowercase hex SHA-256 digest");

/** Short, human-readable text such as a summary or error message. */
export const shortTextSchema = z.string().min(1).max(2_000);

/**
 * `fixture` is the deterministic test provider in `@founderos/providers/fixture`.
 * It replays scripted streams and is never offered as a real provider.
 */
export const providerIdSchema = z.enum([
  "codex-app-server",
  "claude-code",
  "fixture",
]);
export type ProviderId = z.infer<typeof providerIdSchema>;

/**
 * Identity that every run-scoped event and outcome keeps, including unsupported
 * and failed outcomes, so a run, its native thread and turn can always be
 * correlated.
 */
export const runIdentitySchema = z.strictObject({
  runId: idSchema,
  /** Provider-native thread or session ID. */
  providerSessionId: idSchema.optional(),
  /** Provider-native turn ID. */
  providerTurnId: idSchema.optional(),
});
export type RunIdentity = z.infer<typeof runIdentitySchema>;

/**
 * Where a capability or behavior claim comes from. `live` means a real process
 * or account check; `schema` means the installed runtime's generated schema
 * declares it; `documentation` means official docs or the compatibility notes
 * describe it.
 */
export const evidenceRefSchema = z.strictObject({
  kind: z.enum(["live", "fixture", "schema", "documentation"]),
  /** Repository-relative path or official URL. */
  ref: z.string().min(1).max(500),
  note: z.string().max(500).optional(),
});
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
