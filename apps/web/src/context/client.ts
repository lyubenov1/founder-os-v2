import type { ApiResult } from "../chat/client";
import { chatRequest } from "../chat/client";

type ContextDocument = {
  documentId: string;
  title: string;
  revision: number;
  size: number;
};

export type ContextSettings = {
  revision: number;
  ownerProfile: boolean;
  research: boolean;
  profile: ContextDocument | null;
  documents: ContextDocument[];
  marks: {
    documentId: string;
    role: "constraint" | "preference";
    title: string;
    available: boolean;
  }[];
  /** The research document, which the app writes. */
  recordId: string | null;
  limits: { documents: number; bytes: number };
};

export function contextRequest(
  project: string,
  change?: unknown,
): Promise<ApiResult<ContextSettings>> {
  return chatRequest<ContextSettings>(
    change === undefined ? "GET" : "POST",
    `/api/context?project=${encodeURIComponent(project)}`,
    change,
  );
}

export const sizeText = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
