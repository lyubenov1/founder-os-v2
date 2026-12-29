import { projectPage } from "../project-page";
import { MemoryWorkspace } from "./memory-workspace";

export const metadata = { title: "Knowledge review" };

/** A link from a chat message or a document revision starts a proposal. */
async function sourceOf(
  searchParams: Promise<Record<string, string | string[] | undefined>>,
) {
  const { message, document, revision, record, id, seq } = await searchParams;
  if (
    (record === "insight" ||
      record === "decision" ||
      record === "experiment" ||
      record === "claim") &&
    typeof id === "string"
  )
    return {
      record,
      id,
      ...(typeof seq === "string" && { seq: Number(seq) }),
    } as const;
  if (typeof message === "string") return { messageId: message };
  return typeof document === "string" && typeof revision === "string"
    ? { documentId: document, sha256: revision }
    : undefined;
}

export default async function MemoryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { project } = await searchParams;
  const from = await sourceOf(searchParams);
  return projectPage("memory", "Knowledge review", project, (id) => (
    <MemoryWorkspace key={id} initialProjectId={id} from={from} />
  ));
}
