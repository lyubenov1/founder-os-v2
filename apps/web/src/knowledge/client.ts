import type { KnowledgeService } from "@founderos/agents";
import type { ApiResult } from "../chat/client";
import { chatRequest } from "../chat/client";

export type ProposalSummary = Awaited<
  ReturnType<KnowledgeService["list"]>
>[number];
export type ProposalDetail = NonNullable<
  Awaited<ReturnType<KnowledgeService["detail"]>>
>;
export type ProposalSourceText = {
  text: string;
  author: "model" | "owner";
  label: string;
  /** Records only. */
  outside?: boolean;
  sha256?: string;
};

export function knowledgeRequest<T>(
  project: string,
  path = "",
  body?: unknown,
  query: Record<string, string> = {},
): Promise<ApiResult<T>> {
  return chatRequest<T>(
    body === undefined ? "GET" : "POST",
    `/api/knowledge${path}?${new URLSearchParams({ project, ...query })}`,
    body,
  );
}

const errors: Record<string, string> = {
  text_not_in_source: "The text must be an exact part of the source.",
  source_unavailable: "The source is not available.",
  invalid_target: "That destination cannot be used.",
  sign_in_required:
    "Your session ended. Sign in again in another tab, then try again here.",
  invalid_path:
    "Use a path such as knowledge/notes.md, without hidden or `..` parts.",
  target_unavailable: "The destination document is not available.",
  passage_not_unique:
    "The passage to replace must appear exactly once in the document.",
  folder_missing:
    "That folder does not exist. Create it first or choose another path.",
  invalid_utf8: "The text has characters that cannot be saved.",
  label_hidden:
    "Written like this, a code block or the front matter would hide a label, or change how later text is shown. Choose another place, or complete the code blocks in the text.",
  exists: "Something already exists at that path.",
  review_outdated: "This changed since you opened it. Read it again.",
  conflicted:
    "The destination changed, so nothing was written. Review it against the current document.",
  wrong_state: "That is no longer possible for this proposal.",
  request_changed:
    "An earlier version of this was already saved as a proposal; it is in the list. Your text is kept: create again to save it as another proposal.",
  changed_since:
    "The document changed after this was applied, so it cannot be undone here. Edit it on the Documents page.",
  write_failed:
    "Approved, but not applied: the document could not be written. You can retry.",
  invalid_input: "Check the fields and try again.",
  too_large: "The document would be larger than 1 MiB.",
  not_found: "This proposal does not exist.",
};

export const knowledgeErrorText = (code: string) =>
  errors[code] ?? "The request failed. Try again.";
