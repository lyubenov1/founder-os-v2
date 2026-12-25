import { z } from "zod";

const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "localhost"] as const;
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export const DEFAULT_DB_PORT = 55400;
export const DEFAULT_TEST_DB_PORT = 55500;

const port = z.coerce.number().int().min(1024).max(65535);

const environmentSchema = z.object({
  FOUNDEROS_DB_HOST: z
    .string()
    .default("127.0.0.1")
    .refine((host) => (LOOPBACK_HOSTS as readonly string[]).includes(host), {
      message: `must be a loopback host (${LOOPBACK_HOSTS.join(", ")})`,
    }),
  FOUNDEROS_DB_PORT: port.default(DEFAULT_DB_PORT),
  FOUNDEROS_TEST_DB_PORT: port.default(DEFAULT_TEST_DB_PORT),
  FOUNDEROS_DB_USER: z
    .string()
    .regex(IDENTIFIER, "must be a lowercase identifier")
    .default("founderos"),
  FOUNDEROS_DB_NAME: z
    .string()
    .regex(IDENTIFIER, "must be a lowercase identifier")
    .default("founderos"),
  FOUNDEROS_DB_PASSWORD: z
    .string({ error: "is required" })
    .min(16, "must be at least 16 characters"),
});

export type DatabaseInstance = "development" | "test";

export type DatabaseConfig = {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
};

export class DatabaseConfigError extends Error {
  override readonly name = "DatabaseConfigError";
}

function present(env: NodeJS.ProcessEnv) {
  // Treat empty values as unset so `.env.example` placeholders fall back to defaults.
  return Object.fromEntries(
    Object.entries(env).filter(
      ([, value]) => value !== undefined && value !== "",
    ),
  );
}

/**
 * Reads the local PostgreSQL settings. Only loopback hosts are accepted. Error
 * messages name the invalid settings but never include their values.
 */
export function loadDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
  instance: DatabaseInstance = "development",
): DatabaseConfig {
  const parsed = environmentSchema.safeParse(present(env));
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join(".")} ${issue.message}`)
      .join("; ");
    throw new DatabaseConfigError(`Invalid database settings: ${problems}`);
  }
  const settings = parsed.data;
  return {
    host: settings.FOUNDEROS_DB_HOST,
    port:
      instance === "test"
        ? settings.FOUNDEROS_TEST_DB_PORT
        : settings.FOUNDEROS_DB_PORT,
    user: settings.FOUNDEROS_DB_USER,
    password: settings.FOUNDEROS_DB_PASSWORD,
    database: settings.FOUNDEROS_DB_NAME,
  };
}

/** A log-safe description of a connection target, without the password. */
export function describeDatabase(config: DatabaseConfig) {
  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  return `postgresql://${config.user}@${host}:${config.port}/${config.database}`;
}
