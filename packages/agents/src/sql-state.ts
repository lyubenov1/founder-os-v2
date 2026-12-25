/** The first string under `key` on the error or one of its causes. */
function find(error: unknown, key: "code" | "constraint") {
  for (
    let current: unknown = error;
    current instanceof Error;
    current = current.cause
  ) {
    const value = (current as { code?: unknown; constraint?: unknown })[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/** The SQLSTATE of a database error, found through its causes. */
export const sqlStateOf = (error: unknown) => find(error, "code");

/** The constraint a database error names, found through its causes. */
export const constraintOf = (error: unknown) => find(error, "constraint");

/**
 * What a log may say about an unexpected error: its SQLSTATE, Node or own code,
 * else its class. Never the message, which can hold paths, values or SQL.
 */
export const causeCode = (error: unknown) =>
  find(error, "code") ?? (error instanceof Error ? error.name : "unknown");
