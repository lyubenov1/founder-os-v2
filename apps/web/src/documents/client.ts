import { csrfHeader } from "../csrf";

/* Browser calls to the documents API. A refusal keeps the typed error. */

export type DocumentSummary = {
  id: string;
  scope: "owner" | "project";
  path: string;
  kind: string;
  title: string;
  revision: string;
  /** Only its first part is searchable. */
  partial: boolean;
  indexState: "indexed" | "pending" | "failed";
};

export type DocumentDetail = {
  document: DocumentSummary;
  /** `null` when the file is missing. */
  content: string | null;
  revisions: { seq: number; origin: string; createdAt: string }[];
};

export type DocumentList = {
  projectId: string;
  documents: DocumentSummary[];
  excluded: DocumentSummary[];
  conflicts: (DocumentSummary & { locations: string[]; release: string })[];
  missing: DocumentSummary[];
  problems: {
    path: string;
    reason: string;
    assignable: boolean;
    completable: boolean;
  }[];
  watcher: { watching: boolean; failed: boolean };
};

export type SearchResult = {
  documentId: string;
  title: string;
  path: string;
  revision: string;
  heading: string;
  start: number;
  end: number;
  score: number;
  snippet: string;
  by: ("text" | "meaning")[];
  matched: { fields: ("title" | "heading" | "text")[]; terms: string[] };
};

export type SearchResponse = {
  projectId: string;
  mode: "text" | "hybrid";
  reason:
    | "not_configured"
    | "invalid_configuration"
    | "unreachable"
    | "rejected"
    | "invalid_response"
    | "wrong_dimension"
    | "partly_indexed"
    | null;
  embeddings: { embedded: number; total: number; refused: number } | null;
  total: number;
  offset: number;
  index: { pending: number; failed: number; partial: number };
  results: SearchResult[];
};

export type ApiError = {
  code: string;
  currentRevision?: string | null;
  currentContent?: string | null;
  /** Why a document is still in conflict. */
  reasons?: string[];
};

export async function documentRequest<T>(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
): Promise<{ ok: true; data: T } | { ok: false; error: ApiError }> {
  try {
    const response = await fetch(path, {
      method,
      headers: {
        ...(method === "GET" ? {} : { [csrfHeader]: "1" }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const data = (await response.json()) as T & { error?: ApiError };
    return response.ok
      ? { ok: true, data }
      : { ok: false, error: data.error ?? { code: "unavailable" } };
  } catch {
    return { ok: false, error: { code: "unavailable" } };
  }
}

export function documentErrorText(code: string) {
  if (code === "not_found")
    return "This document is not available. Check the scan problems below.";
  if (code === "conflict")
    return "A document here is in conflict. Resolve it first; nothing was changed.";
  if (code === "changed")
    return "The other locations changed since you loaded this page. Check the list and try again.";
  if (code === "excluded")
    return "An excluded document holds that path. Include it again or rename the file first; nothing was moved.";
  if (code === "exists") return "A file already exists there.";
  if (code === "invalid_path")
    return "Use a relative path to a .md file in brain, knowledge, inbox or artifacts.";
  if (code === "refused_by_history")
    return "The document history cannot keep a file or folder with this name. Nothing was changed.";
  if (code === "unstorable_title")
    return "The title holds a character that cannot be stored. Nothing was saved.";
  if (code === "too_large") return "The text is larger than 1 MiB.";
  if (code === "sign_in_required")
    return "Your session ended. Sign in again in another tab, then try again here.";
  return "FounderOS could not complete the request. Try again.";
}

/** A stored path as the lists show it: without the folder of its project. */
export const pathInProject = (path: string) =>
  path.replace(/^projects\/[^/]+\//, "");

/**
 * The active project document at a path such as `brain/strategy.md`: `null`
 * when there is none, or the error when the list could not be read.
 */
export async function documentAt(projectId: string, path: string) {
  const list = await documentRequest<DocumentList>(
    "GET",
    `/api/documents?project=${encodeURIComponent(projectId)}`,
  );
  if (!list.ok) return list;
  const found = list.data.documents.find(
    (document) =>
      document.scope === "project" && pathInProject(document.path) === path,
  );
  return { ok: true as const, data: found ?? null };
}

/** The words an address asks for, checked as the server checks them. */
export function readSearch(
  params: Record<string, string | string[] | undefined>,
) {
  const q = typeof params.q === "string" ? params.q.trim() : "";
  return {
    query: q.length <= 200 && !q.includes("\0") ? q : "",
    owner: params.owner === "1",
  };
}

/** The address of a search, so that Back returns to it. */
export function searchAddress(project: string, query: string, owner: boolean) {
  const params = new URLSearchParams({ project });
  if (query) params.set("q", query);
  if (owner) params.set("owner", "1");
  return `/search?${params}`;
}
