import { createHash } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import { decodeUtf8, foldName, readRevision } from "@founderos/knowledge";
import { and, asc, desc, eq, inArray, or } from "drizzle-orm";
import {
  CONTEXT_MANIFEST_FORMAT,
  MAX_CONTEXT_BYTES,
  MAX_CONTEXT_DOCUMENTS,
  MAX_MATCHED_DOCUMENTS,
  planContext,
  renderContextPrompt,
  sameDocuments,
  type ContextCandidate,
  type ContextItem,
  type ContextManifest,
  type ContextMark,
  type ContextOmission,
  type ContextRole,
} from "./context-plan.js";
import { MAX_PROMPT_CHARS, type Tx } from "./conversations.js";
import { readable } from "./documents.js";
import {
  isResearchDocument,
  matchingDocuments,
  researchRecord,
  researchSaves,
} from "./research-records.js";
import type { TerminationIntent } from "./runs.js";
import { causeCode } from "./sql-state.js";

/*
 * Context settings of a project, the manifest written with each turn, and the
 * checks the worker makes before documents reach a provider. Manifests and
 * outcomes are never changed (database triggers).
 */

const {
  projectContextSettings: settings,
  projectContextItems: marks,
  runContextManifests: manifests,
  runContextOutcomes: outcomes,
  documents,
  documentRevisions,
  runs,
} = schema;

export type MarkRole = "constraint" | "preference";

export type ContextSelection = { add: string[]; leaveOut: string[] };

/** Asks for the documents that a turn needs without the owner choosing them. */
export type AutomaticContext = {
  message: string;
  /** Documents near the message in meaning, if that could be searched. */
  near?: readonly string[];
};

export type ContextRejection =
  | "constraint_required"
  | "constraint_unavailable"
  | "constraints_too_large"
  /** A turn that must be sent whole does not fit. */
  | "turn_too_large"
  /** The documents are not the ones the owner was shown. */
  | "context_changed"
  | "document_unavailable";

export type BuiltManifest =
  | { status: "built"; manifest: ContextManifest }
  | { status: "rejected"; reason: ContextRejection };

export type ManifestScope = {
  workspaceId: string;
  projectId: string;
  historyMessageIds: string[];
};

/** Builds a turn's manifest inside the turn's transaction. */
export type BuildManifest = (
  tx: Tx,
  scope: ManifestScope,
) => Promise<BuiltManifest>;

export type WithheldReason =
  "excluded" | "conflict" | "missing" | "unavailable" | "unreadable";

export type ContextOutcome = {
  sent: string[];
  withheld: { documentId: string; reason: WithheldReason }[];
};

export type ContextDocument = {
  documentId: string;
  role: ContextRole;
  title: string;
  text: string;
};

export type RerunProblem = {
  documentId: string;
  title: string;
  role: ContextRole;
  problem:
    "missing" | "excluded" | "unavailable" | "changed" | "added" | "limit";
};

/** One string per reported problem, which the owner sends back to confirm. */
export const problemKey = (problem: RerunProblem) =>
  `${problem.documentId}:${problem.problem}`;

type Source = Database | Tx;

async function settingsOf(source: Source, projectId: string) {
  const [row] = await source
    .select()
    .from(settings)
    .where(eq(settings.projectId, projectId));
  return {
    revision: row?.revision ?? 0,
    ownerProfile: row?.ownerProfile ?? false,
    research: row?.research ?? false,
  };
}

async function marksOf(source: Source, projectId: string) {
  return source
    .select({
      documentId: marks.documentId,
      role: marks.role,
      title: documents.title,
      status: documents.status,
    })
    .from(marks)
    .innerJoin(documents, eq(documents.id, marks.documentId))
    .where(eq(marks.projectId, projectId))
    .orderBy(asc(documents.title), asc(documents.id));
}

/** The marks as a manifest keeps them. */
const keptMarks = (marked: Awaited<ReturnType<typeof marksOf>>) =>
  marked.map(({ documentId, title, role }): ContextMark => ({
    documentId,
    title,
    role: role as MarkRole,
  }));

/** The documents of the project, and of the owner, that may be read now. */
async function availableDocuments(
  source: Source,
  workspaceId: string,
  projectId: string,
) {
  const rows = await source
    .select({
      documentId: documents.id,
      scope: documents.scope,
      kind: documents.kind,
      title: documents.title,
      revision: documentRevisions.seq,
      sha256: documentRevisions.sha256,
      size: documentRevisions.size,
    })
    .from(documents)
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.documentId, documents.id),
        eq(documentRevisions.sha256, documents.currentRevision),
      ),
    )
    .where(readable(workspaceId, projectId, true))
    .orderBy(
      asc(documents.title),
      asc(documents.id),
      desc(documentRevisions.seq),
    );
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows)
    if (!latest.has(row.documentId)) latest.set(row.documentId, row);
  return latest;
}

/** The owner profile's record, whatever its state. */
async function ownerDocument(source: Source, workspaceId: string) {
  const [row] = await source
    .select({ documentId: documents.id, title: documents.title })
    .from(documents)
    .where(
      and(eq(documents.workspaceId, workspaceId), eq(documents.scope, "owner")),
    )
    .orderBy(desc(documents.updatedAt))
    .limit(1);
  return row;
}

/**
 * Why a document may not be read now, or null when it may. The owner profile
 * may be read only while the project has it turned on.
 */
async function unavailability(
  source: Source,
  workspaceId: string,
  projectId: string,
  item: { documentId: string; role: ContextRole },
): Promise<WithheldReason | null> {
  const includeOwner = item.role === "profile";
  const [found] = await source
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        readable(workspaceId, projectId, includeOwner),
        eq(documents.id, item.documentId),
      ),
    );
  if (found) {
    const allowed =
      !includeOwner || (await settingsOf(source, projectId)).ownerProfile;
    return allowed ? null : "unavailable";
  }
  const [row] = await source
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, item.documentId),
        eq(documents.workspaceId, workspaceId),
      ),
    );
  const owned =
    row &&
    (row.projectId === projectId || (includeOwner && row.scope === "owner"));
  if (!owned) return "unavailable";
  // Active but not readable means a scan is holding it for a conflict.
  return row.status === "active" ? "conflict" : row.status;
}

export async function storedManifest(source: Source, runId: string) {
  const [row] = await source
    .select({ manifest: manifests.manifest })
    .from(manifests)
    .where(eq(manifests.runId, runId));
  return row ? (row.manifest as ContextManifest) : null;
}

/** The pinned documents a provider session must keep agreeing with. */
function standing(manifest: ContextManifest | null) {
  return (manifest?.items ?? [])
    .filter((item) => item.role !== "reference")
    .map((item) => `${item.role}:${item.documentId}:${item.sha256}`)
    .sort()
    .join("\n");
}

/** The manifests of every turn of a branch that used a provider session. */
async function sessionManifests(
  source: Source,
  branchId: string,
  providerSessionId: string,
) {
  const rows = await source
    .select({ manifest: manifests.manifest })
    .from(manifests)
    .innerJoin(runs, eq(runs.id, manifests.runId))
    .where(
      and(
        eq(runs.branchId, branchId),
        eq(runs.providerSessionId, providerSessionId),
      ),
    );
  return rows.map((row) => row.manifest as ContextManifest);
}

/** Whether the owner allows web research in the project now. */
export async function researchAllowed(source: Source, projectId: string) {
  return (await settingsOf(source, projectId)).research;
}

/**
 * Which of the documents may hold more than the owner's own words: a change
 * with a model's words or captured text was ever approved for one, for its
 * path or for a text it had. A preference file also counts as a copy of the
 * same file of every other project, because copies are not recorded.
 */
export async function textNotOwn(
  source: Source,
  documentIds: readonly string[],
) {
  const {
    knowledgeProposalVersions: versions,
    knowledgeProposalEvents: events,
  } = schema;
  if (documentIds.length === 0) return new Set<string>();
  const changes = await source
    .select({
      target: versions.documentId,
      path: versions.path,
      written: events.documentId,
      sha256: events.resultSha256,
    })
    .from(events)
    .innerJoin(
      versions,
      and(
        eq(versions.proposalId, events.proposalId),
        eq(versions.version, events.version),
      ),
    )
    .where(
      and(
        or(eq(versions.author, "model"), eq(versions.outside, true)),
        inArray(events.type, ["approved", "applied"]),
      ),
    );
  const place = (path: string) =>
    foldName(path).replace(/^projects\/[^/]+\/(?=brain\/)/, "");
  const ids = new Set(changes.flatMap((one) => [one.target, one.written]));
  const places = new Set(changes.map((one) => place(one.path)));
  const texts = new Set(changes.map((one) => one.sha256));
  const rows = await source
    .select({
      id: documents.id,
      path: documents.path,
      sha256: documentRevisions.sha256,
    })
    .from(documents)
    .leftJoin(documentRevisions, eq(documentRevisions.documentId, documents.id))
    .where(inArray(documents.id, [...documentIds]));
  return new Set(
    rows
      .filter(
        (row) =>
          ids.has(row.id) ||
          places.has(place(row.path)) ||
          (row.sha256 !== null && texts.has(row.sha256)),
      )
      .map((row) => row.id),
  );
}

/** The text of a pinned revision, checked against its hash. */
async function pinnedText(
  source: Source,
  workspaceDir: string,
  projectId: string,
  item: ContextItem,
) {
  const [revision] = await source
    .select()
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.documentId, item.documentId),
        eq(documentRevisions.seq, item.revision),
      ),
    );
  const bytes = await readRevision(
    workspaceDir,
    item.role === "profile"
      ? { kind: "owner" }
      : { kind: "project", projectId },
    revision!.gitObjectId,
  );
  if (createHash("sha256").update(bytes).digest("hex") !== item.sha256)
    throw new Error("The revision does not match");
  return decodeUtf8(bytes);
}

/** The pinned items that may not be read now, with why. */
async function withdrawn(source: Source, given: readonly ContextManifest[]) {
  const found: ContextOutcome["withheld"] = [];
  for (const { workspaceId, projectId, items } of given) {
    for (const item of items) {
      const reason = await unavailability(source, workspaceId, projectId, item);
      if (reason) found.push({ documentId: item.documentId, reason });
    }
  }
  return found;
}

/** Locks the settings row, made first if need be, so that marks hold still. */
async function holdSettings(tx: Tx, projectId: string) {
  await tx
    .insert(settings)
    .values({ projectId, revision: 0, ownerProfile: false })
    .onConflictDoNothing();
  await tx
    .select()
    .from(settings)
    .where(eq(settings.projectId, projectId))
    .for("share");
}

/**
 * Whether the run may continue the provider session of the turn before it:
 * the same constraints and preferences, and nothing the session was ever given
 * has been withdrawn since.
 */
export async function contextCompatible(
  tx: Tx,
  previous: { id: string; branchId: string; providerSessionId: string },
  /** The next turn's manifest. */
  after: ContextManifest | null,
) {
  const before = await storedManifest(tx, previous.id);
  if (standing(before) !== standing(after)) return false;
  const session = await sessionManifests(
    tx,
    previous.branchId,
    previous.providerSessionId,
  );
  const given = [...session, ...(after ? [after] : [])];
  return (await withdrawn(tx, given)).length === 0;
}

export function createContextStore(db: Database) {
  /** Changes the settings under the project's lock and raises the revision. */
  async function change(
    projectId: string,
    apply: (tx: Tx, current: { ownerProfile: boolean }) => Promise<boolean>,
    ownerProfile?: boolean,
  ) {
    return db.transaction(async (tx) => {
      await tx
        .insert(settings)
        .values({ projectId, revision: 0, ownerProfile: false })
        .onConflictDoNothing();
      const [current] = await tx
        .select()
        .from(settings)
        .where(eq(settings.projectId, projectId))
        .for("update");
      if (!(await apply(tx, current!))) return current!.revision;
      const revision = current!.revision + 1;
      await tx
        .update(settings)
        .set({
          revision,
          ownerProfile: ownerProfile ?? current!.ownerProfile,
        })
        .where(eq(settings.projectId, projectId));
      return revision;
    });
  }

  return {
    /** The project's settings and what can be chosen for a turn. */
    async view(workspaceId: string, projectId: string) {
      const current = await settingsOf(db, projectId);
      const available = [
        ...(await availableDocuments(db, workspaceId, projectId)).values(),
      ];
      const shown = ({
        documentId,
        title,
        revision,
        size,
      }: (typeof available)[number]) => ({
        documentId,
        title,
        revision,
        size,
      });
      const profile = available.find((d) => d.scope === "owner");
      const marked = await marksOf(db, projectId);
      const readableIds = new Set(available.map((d) => d.documentId));
      const record = await researchRecord(db, projectId);
      return {
        ...current,
        profile: profile ? shown(profile) : null,
        documents: available.filter((d) => d.scope === "project").map(shown),
        marks: marked.map((mark) => ({
          documentId: mark.documentId,
          role: mark.role as MarkRole,
          title: mark.title,
          available: readableIds.has(mark.documentId),
        })),
        /** The research document, which the app writes. */
        recordId:
          record && readableIds.has(record.documentId)
            ? record.documentId
            : null,
      };
    },

    /**
     * Marks or unmarks a document. Only an active one of the project is marked,
     * and never one the app made for research: it holds text from outside, and
     * the app changes it.
     */
    async setRole(
      workspaceId: string,
      projectId: string,
      documentId: string,
      role: MarkRole | null,
    ): Promise<{ status: "saved" | "not_found" | "research_record" }> {
      let found = true;
      let record = false;
      await change(projectId, async (tx) => {
        const where = and(
          eq(marks.projectId, projectId),
          eq(marks.documentId, documentId),
        );
        const [mark] = await tx.select().from(marks).where(where);
        if (role === null) {
          if (!mark) return false;
          await tx.delete(marks).where(where);
          return true;
        }
        const [document] = await tx
          .select({ id: documents.id, path: documents.path })
          .from(documents)
          .where(
            and(
              readable(workspaceId, projectId, false),
              eq(documents.id, documentId),
            ),
          );
        if (!document) {
          found = false;
          return false;
        }
        record = await isResearchDocument(tx, projectId, document);
        if (record) return false;
        if (mark?.role === role) return false;
        await tx
          .insert(marks)
          .values({ projectId, documentId, role })
          .onConflictDoUpdate({
            target: [marks.projectId, marks.documentId],
            set: { role },
          });
        return true;
      });
      return {
        status: record ? "research_record" : found ? "saved" : "not_found",
      };
    },

    /** No part of a manifest, so it does not raise the revision. */
    async setResearch(projectId: string, research: boolean) {
      await db
        .insert(settings)
        .values({ projectId, revision: 0, ownerProfile: false, research })
        .onConflictDoUpdate({ target: settings.projectId, set: { research } });
    },

    /**
     * Gives a new project the owner profile, and marks its copies of the
     * owner's preference files. `copy` makes them and names their paths. All
     * settings appear at once, so a project that has any is left as it is: a
     * repeated request finishes what a crash cut off and undoes no choice.
     */
    async inherit(projectId: string, copy: () => Promise<string[]>) {
      const settled = async (source: Source) =>
        (
          await source
            .select({ id: settings.projectId })
            .from(settings)
            .where(eq(settings.projectId, projectId))
        ).length > 0;
      if (await settled(db)) return;
      const paths = await copy();
      await db.transaction(async (tx) => {
        const added = await tx
          .insert(settings)
          .values({ projectId, revision: 1, ownerProfile: true })
          .onConflictDoNothing()
          .returning({ id: settings.projectId });
        if (added.length === 0) return;
        const copies = await tx
          .select({ documentId: documents.id })
          .from(documents)
          .where(
            and(
              eq(documents.projectId, projectId),
              eq(documents.status, "active"),
              inArray(documents.path, paths),
            ),
          );
        if (copies.length > 0)
          await tx.insert(marks).values(
            copies.map(({ documentId }) => ({
              projectId,
              documentId,
              role: "preference",
            })),
          );
      });
    },

    async setOwnerProfile(projectId: string, enabled: boolean) {
      await change(
        projectId,
        (_tx, current) => Promise.resolve(current.ownerProfile !== enabled),
        enabled,
      );
    },

    /**
     * The manifest of a new turn with the owner's choices for it. With `whole`,
     * a turn that does not fit is refused instead of leaving documents out, and
     * `whole.tooLarge` is told the size. A turn with other documents than the
     * owner was shown is refused too.
     */
    selection(
      choice: ContextSelection,
      whole?: {
        prompt: string;
        workspaceDir: string;
        /** The documents the owner was shown. */
        documents: string[];
        tooLarge: (message: string) => void;
      },
      automatic?: AutomaticContext,
    ): BuildManifest {
      return async (tx, scope) => {
        const { workspaceId, projectId } = scope;
        await holdSettings(tx, projectId);
        const current = await settingsOf(tx, projectId);
        const available = await availableDocuments(tx, workspaceId, projectId);
        const marked = await marksOf(tx, projectId);
        const leaveOut = new Set(choice.leaveOut);
        const candidates: ContextCandidate[] = [];
        const omitted: ContextOmission[] = [];
        const chosen = new Set<string>();
        const offer = (
          documentId: string,
          role: ContextRole,
          title: string,
          automatic?: ContextCandidate["automatic"],
        ) => {
          chosen.add(documentId);
          const found = available.get(documentId);
          if (leaveOut.has(documentId))
            omitted.push({ documentId, title, role, reason: "owner" });
          else if (!found)
            omitted.push({ documentId, title, role, reason: "unavailable" });
          else {
            const { revision, sha256, size } = found;
            candidates.push({
              documentId,
              role,
              title: found.title,
              revision,
              sha256,
              size,
              ...(automatic && { automatic }),
            });
          }
        };
        for (const mark of marked) {
          const role = mark.role as MarkRole;
          if (role === "constraint") {
            if (leaveOut.has(mark.documentId))
              return { status: "rejected", reason: "constraint_required" };
            if (!available.has(mark.documentId))
              return { status: "rejected", reason: "constraint_unavailable" };
          }
          offer(mark.documentId, role, mark.title);
        }
        // A profile that is turned on but unavailable is named as left out.
        const profile = current.ownerProfile
          ? ([...available.values()].find((d) => d.scope === "owner") ??
            (await ownerDocument(tx, workspaceId)))
          : undefined;
        if (profile) offer(profile.documentId, "profile", profile.title);
        const added: string[] = [];
        for (const documentId of new Set(choice.add)) {
          if (chosen.has(documentId)) continue;
          const found = available.get(documentId);
          if (!found || found.scope !== "project" || leaveOut.has(documentId))
            return { status: "rejected", reason: "document_unavailable" };
          added.push(documentId);
          offer(documentId, "reference", found.title);
        }
        let unmatched: number | undefined;
        if (automatic) {
          const isOpen = (id: string) =>
            !chosen.has(id) && available.get(id)?.scope === "project";
          const record = await researchRecord(tx, projectId);
          if (record && isOpen(record.documentId)) {
            const { documentId, title } = available.get(record.documentId)!;
            offer(documentId, "reference", title, "record");
          }
          const matches = new Set([
            ...(await matchingDocuments(
              tx,
              workspaceId,
              projectId,
              automatic.message,
              isOpen,
            )),
            ...(automatic.near ?? []),
          ]);
          for (const id of [...matches]
            .filter(isOpen)
            .slice(0, MAX_MATCHED_DOCUMENTS))
            offer(id, "reference", available.get(id)!.title, "match");
          unmatched = [...available.keys()].filter(isOpen).length;
        }
        if (
          whole &&
          !sameDocuments(
            whole.documents,
            candidates.map((item) => item.documentId),
          )
        )
          return { status: "rejected", reason: "context_changed" };
        const plan = planContext(candidates);
        if (whole && (plan.status !== "planned" || plan.omitted.length > 0)) {
          const bytes = candidates.reduce((sum, item) => sum + item.size, 0);
          whole.tooLarge(
            `The documents are ${candidates.length} with ${bytes} bytes; a turn carries at most ${MAX_CONTEXT_DOCUMENTS} with ${MAX_CONTEXT_BYTES} bytes.`,
          );
          return { status: "rejected", reason: "turn_too_large" };
        }
        if (plan.status !== "planned")
          return { status: "rejected", reason: plan.status };
        if (whole) {
          const read: { role: ContextRole; title: string; text: string }[] = [];
          for (const item of plan.items) {
            const text = await pinnedText(
              tx,
              whole.workspaceDir,
              projectId,
              item,
            ).catch(() => null);
            if (text === null)
              return { status: "rejected", reason: "document_unavailable" };
            read.push({ role: item.role, title: item.title, text });
          }
          const size = renderContextPrompt(read, whole.prompt).length;
          if (size > MAX_PROMPT_CHARS) {
            whole.tooLarge(
              `The request with its documents is ${size} characters; the limit is ${MAX_PROMPT_CHARS}.`,
            );
            return { status: "rejected", reason: "turn_too_large" };
          }
        }
        return {
          status: "built",
          manifest: {
            format: CONTEXT_MANIFEST_FORMAT,
            workspaceId,
            projectId,
            settingsRevision: current.revision,
            ownerProfile: current.ownerProfile,
            marks: keptMarks(marked),
            items: plan.items,
            added,
            leftOut: [...leaveOut].filter((id) => chosen.has(id)),
            historyMessageIds: scope.historyMessageIds,
            omitted: [...omitted, ...plan.omitted],
            ...(unmatched !== undefined && { unmatched }),
          },
        };
      };
    },

    /**
     * What has changed for running a recorded turn again with the same pinned
     * revisions, and whether a required document stands in the way.
     */
    async rerunCheck(runId: string) {
      const original = await storedManifest(db, runId);
      if (!original) return null;
      return rerun(db, original);
    },

    /** The manifest of a run-again turn, refused unless the owner saw every problem. */
    rerunManifest(
      original: ContextManifest,
      confirmed: readonly string[],
      onProblems: (problems: RerunProblem[]) => void,
    ): BuildManifest {
      return async (tx, scope) => {
        await holdSettings(tx, scope.projectId);
        const checked = await rerun(tx, original);
        if (checked.blocked)
          return { status: "rejected", reason: "constraint_unavailable" };
        if (
          checked.problems.some(
            (problem) => !confirmed.includes(problemKey(problem)),
          )
        ) {
          onProblems(checked.problems);
          return { status: "rejected", reason: "document_unavailable" };
        }
        const plan = planContext(checked.candidates);
        if (plan.status !== "planned")
          return { status: "rejected", reason: plan.status };
        const current = await settingsOf(tx, scope.projectId);
        return {
          status: "built",
          manifest: {
            ...original,
            settingsRevision: current.revision,
            ownerProfile: current.ownerProfile,
            marks: keptMarks(checked.marked),
            items: plan.items,
            historyMessageIds: scope.historyMessageIds,
            omitted: [...checked.omitted, ...plan.omitted],
          },
        };
      };
    },

    researchSaves: (projectId: string, runIds: readonly string[]) =>
      researchSaves(db, projectId, runIds),

    /** Manifests and outcomes of runs, and what has changed since, by run. */
    async forRuns(workspaceId: string, projectId: string, runIds: string[]) {
      if (runIds.length === 0) return new Map<string, never>();
      const rows = await db
        .select({
          runId: manifests.runId,
          manifest: manifests.manifest,
          outcome: outcomes.outcome,
        })
        .from(manifests)
        .leftJoin(outcomes, eq(outcomes.runId, manifests.runId))
        .where(inArray(manifests.runId, runIds));
      const current = await settingsOf(db, projectId);
      const marked = await marksOf(db, projectId);
      const available = await availableDocuments(db, workspaceId, projectId);
      return new Map(
        rows.map((row) => {
          const manifest = row.manifest as ContextManifest;
          const changes: string[] = [];
          if (manifest.settingsRevision !== current.revision) {
            const now = new Map(marked.map((m) => [m.documentId, m.role]));
            const then = new Map(
              manifest.marks.map((m) => [m.documentId, m.role]),
            );
            for (const mark of manifest.marks) {
              if (now.get(mark.documentId) !== mark.role)
                changes.push(`"${mark.title}" is no longer a ${mark.role}.`);
            }
            for (const mark of marked) {
              if (then.get(mark.documentId) !== mark.role)
                changes.push(`"${mark.title}" is now a ${mark.role}.`);
            }
            if (manifest.ownerProfile !== current.ownerProfile)
              changes.push(
                `The owner profile is now ${current.ownerProfile ? "on" : "off"}.`,
              );
          }
          for (const item of manifest.items) {
            const found = available.get(item.documentId);
            if (found && found.sha256 !== item.sha256)
              changes.push(`"${item.title}" has a newer revision.`);
          }
          return [
            row.runId,
            {
              manifest,
              outcome: (row.outcome as ContextOutcome | null) ?? null,
              changes,
            },
          ] as const;
        }),
      );
    },
  };

  /** Checks a recorded manifest against what is allowed now. */
  async function rerun(source: Source, original: ContextManifest) {
    const { workspaceId, projectId } = original;
    const current = await settingsOf(source, projectId);
    const available = await availableDocuments(source, workspaceId, projectId);
    const marked = await marksOf(source, projectId);
    const constraints = new Set(
      marked.filter((m) => m.role === "constraint").map((m) => m.documentId),
    );
    const problems: RerunProblem[] = [];
    const candidates: ContextCandidate[] = [];
    const omitted: ContextOmission[] = original.omitted.filter(
      (entry) => entry.reason === "owner",
    );
    let blocked = false;
    for (const item of original.items) {
      const { documentId, title, sha256, size, revision, automatic } = item;
      const role = constraints.has(documentId) ? "constraint" : item.role;
      const reason =
        role === "profile" && !current.ownerProfile
          ? "unavailable"
          : await unavailability(source, workspaceId, projectId, item);
      if (reason) {
        if (role === "constraint") blocked = true;
        problems.push({
          documentId,
          title,
          role,
          problem:
            reason === "excluded" || reason === "missing"
              ? reason
              : "unavailable",
        });
        omitted.push({ documentId, title, role, reason: "unavailable" });
        continue;
      }
      if (available.get(documentId)?.sha256 !== sha256)
        problems.push({ documentId, title, role, problem: "changed" });
      candidates.push({
        documentId,
        role,
        title,
        sha256,
        size,
        revision,
        ...(automatic && role === "reference" && { automatic }),
      });
    }
    // A constraint set since then applies too, at its current revision.
    for (const mark of marked) {
      if (
        mark.role !== "constraint" ||
        original.items.some((item) => item.documentId === mark.documentId)
      )
        continue;
      const found = available.get(mark.documentId);
      if (!found) {
        blocked = true;
        problems.push({
          documentId: mark.documentId,
          title: mark.title,
          role: "constraint",
          problem: "unavailable",
        });
        continue;
      }
      const { documentId, title, revision, sha256, size } = found;
      problems.push({
        documentId,
        title,
        role: "constraint",
        problem: "added",
      });
      candidates.push({
        documentId,
        role: "constraint",
        title,
        revision,
        sha256,
        size,
      });
    }
    // What no longer fits is reported before the run, like any other change.
    const plan = planContext(candidates);
    if (plan.status === "planned") {
      for (const { documentId, title, role } of plan.omitted)
        problems.push({ documentId, title, role, problem: "limit" });
    }
    return { original, marked, problems, candidates, omitted, blocked };
  }
}

export type ContextStore = ReturnType<typeof createContextStore>;

/**
 * Checks every pinned item again and reads the pinned revisions. Returns the
 * prompt to send, or `refused` when a constraint is withheld, with the outcome
 * for `settleContext` to record; it is null when the run has no manifest.
 */
export async function assembleContext(
  db: Database,
  input: {
    runId: string;
    /** Where the revisions are read from; without it documents are withheld. */
    workspaceDir: string | undefined;
    /** The owner's message, with any earlier messages already in it. */
    prompt: string;
    hasHistory: boolean;
    /** The provider session the run is about to continue, if any. */
    session?: { branchId: string; providerSessionId: string };
    /** Called after each document is read, so tests can interrupt. */
    onRead?: (documentId: string) => Promise<unknown>;
  },
): Promise<
  | {
      status: "ready";
      prompt: string;
      outcome: ContextOutcome | null;
      /** What was read for the prompt. */
      documents: ContextDocument[];
    }
  | {
      status: "refused";
      reason: "constraint_withheld" | "session_withdrawn" | "too_large";
      outcome: ContextOutcome;
    }
> {
  const manifest = await storedManifest(db, input.runId);
  if (!manifest)
    return {
      status: "ready",
      prompt: input.prompt,
      outcome: null,
      documents: [],
    };
  const { workspaceId, projectId } = manifest;
  const read: ContextDocument[] = [];
  const outcome: ContextOutcome = { sent: [], withheld: [] };
  let blocked = false;
  for (const item of manifest.items) {
    let reason = await unavailability(db, workspaceId, projectId, item);
    if (!reason) {
      try {
        const text = await pinnedText(db, input.workspaceDir!, projectId, item);
        read.push({
          documentId: item.documentId,
          role: item.role,
          title: item.title,
          text,
        });
        await input.onRead?.(item.documentId);
      } catch (error) {
        console.error("Reading a document for a run failed.", causeCode(error));
        reason = "unreadable";
      }
    }
    if (reason) {
      outcome.withheld.push({ documentId: item.documentId, reason });
      if (item.role === "constraint") blocked = true;
    }
  }
  // Checked last, so it also covers what was withdrawn while reading.
  const late = await withdrawn(db, [
    manifest,
    ...(input.session
      ? await sessionManifests(
          db,
          input.session.branchId,
          input.session.providerSessionId,
        )
      : []),
  ]);
  // A session cannot forget: one that holds a withdrawn document is not used.
  if (input.session) {
    const lost = [
      ...outcome.withheld.filter((entry) => entry.reason !== "unreadable"),
      ...late,
    ];
    if (lost.length > 0) {
      const once = new Map(
        [...outcome.withheld, ...lost].map((entry) => [
          entry.documentId,
          entry,
        ]),
      );
      return {
        status: "refused",
        reason: "session_withdrawn",
        outcome: { sent: [], withheld: [...once.values()] },
      };
    }
  }
  for (const entry of late) {
    const at = read.findIndex((item) => item.documentId === entry.documentId);
    if (at === -1) continue;
    const [item] = read.splice(at, 1);
    outcome.withheld.push(entry);
    if (item!.role === "constraint") blocked = true;
  }
  outcome.sent = read.map((item) => item.documentId);
  const prompt = renderContextPrompt(read, input.prompt, input.hasHistory);
  const tooLarge = prompt.length > MAX_PROMPT_CHARS;
  // Nothing is sent when the run is refused.
  if (blocked || tooLarge) outcome.sent = [];
  if (blocked)
    return { status: "refused", reason: "constraint_withheld", outcome };
  return tooLarge
    ? { status: "refused", reason: "too_large", outcome }
    : { status: "ready", prompt, outcome, documents: read };
}

/**
 * Records once what a run sends and withholds, and decides whether it goes on.
 * The run row is locked, so a stop is either seen here, and nothing is recorded
 * as sent, or recorded after this. Call the provider right after it.
 */
export async function settleContext(
  db: Database,
  input: {
    runId: string;
    ownerId: string;
    outcome: ContextOutcome | null;
    /** A stop the worker knows of, in case it could not be stored. */
    stopping?: TerminationIntent | null;
  },
): Promise<
  | { status: "continue" }
  | { status: "stopped"; intent: TerminationIntent | null }
> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({
        state: runs.state,
        ownerId: runs.ownerId,
        intent: runs.terminationIntent,
      })
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("update");
    const goesOn =
      !input.stopping &&
      run?.state === "running" &&
      run.ownerId === input.ownerId &&
      run.intent === null;
    if (input.outcome) {
      const { sent, withheld } = input.outcome;
      await tx
        .insert(outcomes)
        .values({
          runId: input.runId,
          outcome: { sent: goesOn ? sent : [], withheld },
        })
        .onConflictDoNothing();
    }
    return goesOn
      ? { status: "continue" }
      : { status: "stopped", intent: run?.intent ?? input.stopping ?? null };
  });
}
