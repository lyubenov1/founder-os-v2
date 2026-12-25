import { WorkspaceError } from "@founderos/core/workspace-location";

export type KnowledgeErrorCode =
  | "invalid_path"
  | "unsafe_file"
  | "not_found"
  | "too_large"
  | "invalid_utf8"
  | "limit_reached"
  | "busy"
  | "history"
  /** The history cannot keep this one name; other files are unaffected. */
  | "refused_by_history"
  /** The title holds a character the records cannot store. */
  | "unstorable_title";

export class KnowledgeError extends WorkspaceError {
  override readonly name = "KnowledgeError";
  readonly code: KnowledgeErrorCode;

  constructor(code: KnowledgeErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * For errors of a service shared by the whole web process: each built route
 * has its own copy of the class, so `instanceof` misses those of another one.
 */
export const isKnowledgeError = (error: unknown): error is KnowledgeError =>
  error instanceof Error && error.name === "KnowledgeError";

export function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}
