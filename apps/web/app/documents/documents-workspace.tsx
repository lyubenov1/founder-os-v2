"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  documentErrorText,
  documentRequest,
  pathInProject,
  type ApiError,
  type DocumentDetail,
  type DocumentList,
  type DocumentSummary,
} from "../../src/documents/client";
import { ContextSettingsPanel } from "./context-settings";
import { MarkdownPreview } from "./markdown-preview";
import { useProjects } from "../use-projects";
import { useReady } from "../use-ready";

/** What the editor shows: a stored document, or a file not yet created. */
type Target = {
  title: string;
  scope: "owner" | "project";
  /** Relative to the project folder, or the owner profile path. */
  path: string;
  id: string | null;
};

type Editor = {
  target: Target;
  text: string;
  /** The text as last read or saved, to tell whether there are edits. */
  saved: string;
  /** The file is gone: only history can be shown. */
  missing: boolean;
  revision: string | null;
  revisions: DocumentDetail["revisions"];
  /** The newer text a save ran into. */
  conflict: { revision: string; content: string } | null;
};

/** The size a document can have, as the server limits it. */
const MAX_TEXT_BYTES = 1024 * 1024;

const SLOTS = [
  { title: "Owner profile", scope: "owner", path: "brain/founder.md" },
  { title: "Strategy", scope: "project", path: "brain/strategy.md" },
  { title: "Configuration", scope: "project", path: "brain/configuration.md" },
] as const;

const relativePath = (document: DocumentSummary) =>
  pathInProject(document.path);

const problemText: Record<string, string> = {
  refused_by_history:
    "unavailable: the document history cannot keep a file or folder with this name. Rename it.",
  unstorable_title:
    "unavailable: its title holds a character that cannot be stored. Edit the title.",
};

export function DocumentsWorkspace({
  initialProjectId = "",
}: {
  initialProjectId?: string;
}) {
  const { projects, projectId, setProjectId, projectsFailed, loadProjects } =
    useProjects(initialProjectId);
  const ready = useReady();
  const [list, setList] = useState<DocumentList | null>(null);
  /** Why the list could not be loaded. */
  const [listError, setListError] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [viewed, setViewed] = useState<{ seq: number; content: string }>();
  const [newPath, setNewPath] = useState("");
  const [renameTo, setRenameTo] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [openings, setOpenings] = useState(0);
  const editorHeading = useRef<HTMLHeadingElement>(null);
  /** Answers about another project, or an earlier opening, are dropped. */
  const selected = useRef(projectId);
  const opening = useRef(0);
  const here = () => selected.current === projectId;

  useEffect(() => {
    selected.current = projectId;
  }, [projectId]);

  // The editor is below the lists, so opening a document goes to it.
  useEffect(() => {
    if (openings > 0) editorHeading.current?.focus();
  }, [openings]);

  const query = `?project=${projectId}`;
  /** Until the project is known, nothing can be opened or saved in it. */
  const waiting = busy || !projectId || !ready;

  const load = useCallback(async () => {
    if (!projectId) return null;
    const result = await documentRequest<DocumentList>(
      "GET",
      `/api/documents?project=${projectId}`,
    );
    if (selected.current !== projectId) return null;
    setListError(result.ok ? "" : documentErrorText(result.error.code));
    if (result.ok) setList(result.data);
    return result.ok ? result.data : null;
  }, [projectId]);

  useEffect(() => {
    // Loading sets state only after the request answers.
    void Promise.resolve().then(load);
  }, [load]);

  // A link from a chat run opens one revision of a document.
  const linked = useRef(false);
  useEffect(() => {
    if (!list || linked.current) return;
    linked.current = true;
    const params = new URLSearchParams(window.location.search);
    const document = list.documents.find(
      (entry) => entry.id === params.get("document"),
    );
    const seq = Number(params.get("revision"));
    if (!params.get("document")) return;
    void Promise.resolve().then(async () => {
      if (!document) {
        setMessage("That document is not available here.");
        return;
      }
      await show({
        title: document.title,
        scope: document.scope,
        path: relativePath(document),
        id: document.id,
      });
      if (seq > 0) await view(document.id, seq);
    });
    // Runs once, with the first list.
  }, [list]);

  async function detail(id: string) {
    const result = await documentRequest<DocumentDetail>(
      "GET",
      `/api/documents/${id}${query}`,
    );
    if (!here()) return null;
    if (result.ok) return result.data;
    setMessage(documentErrorText(result.error.code));
    return null;
  }

  /** Asks before unsaved text would be replaced. */
  function mayLeave() {
    return (
      !editor ||
      editor.text === editor.saved ||
      window.confirm("Discard your unsaved text?")
    );
  }

  useEffect(() => {
    if (!editor || editor.text === editor.saved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [editor]);

  /** `keep` is text already sent or loaded; later edits to it are kept. */
  async function show(target: Target, keep?: string) {
    setMessage("");
    setViewed(undefined);
    setRenameTo(target.path);
    const ticket = ++opening.current;
    if (!target.id) {
      setEditor({
        target,
        text: "",
        saved: "",
        missing: false,
        revision: null,
        revisions: [],
        conflict: null,
      });
      setOpenings((count) => count + 1);
      return;
    }
    const found = await detail(target.id);
    if (!found || ticket !== opening.current) return;
    const content = found.content ?? "";
    setEditor((previous) => ({
      target,
      text:
        keep !== undefined && previous && previous.text !== keep
          ? previous.text
          : content,
      saved: content,
      missing: found.content === null,
      revision: found.document.revision,
      revisions: found.revisions,
      conflict: null,
    }));
    if (keep === undefined) setOpenings((count) => count + 1);
  }

  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setMessage("");
    await work();
    setBusy(false);
  }

  function refuse(error: ApiError, current: Editor) {
    if (
      error.code === "stale" &&
      error.currentRevision &&
      typeof error.currentContent === "string"
    ) {
      setEditor({
        ...current,
        conflict: {
          revision: error.currentRevision,
          content: error.currentContent,
        },
      });
      setMessage("This file changed since you opened it. Nothing was saved.");
      return;
    }
    setMessage(documentErrorText(error.code));
  }

  async function opened(
    current: Editor,
    document: DocumentSummary,
    note: string,
    keep: string,
  ) {
    await load();
    if (!here()) return;
    await show(
      { ...current.target, id: document.id, path: relativePath(document) },
      keep,
    );
    if (here()) setMessage(note);
  }

  async function save(current: Editor, expected: string | null) {
    const { target, text } = current;
    if (new Blob([text]).size > MAX_TEXT_BYTES) {
      setMessage(documentErrorText("too_large"));
      return;
    }
    const result = await documentRequest<{ document: DocumentSummary }>(
      target.id ? "PUT" : "POST",
      `/api/documents${target.id ? `/${target.id}` : ""}${query}`,
      target.id
        ? { content: text, expectedRevision: expected }
        : { scope: target.scope, path: target.path, content: text },
    );
    if (!here()) return;
    if (result.ok) {
      await opened(current, result.data.document, "Saved.", text);
      return;
    }
    if (result.error.code !== "exists" || target.id) {
      refuse(result.error, current);
      return;
    }
    // The file appeared before it was indexed. Index it and show both texts.
    await documentRequest("POST", `/api/documents/reindex${query}`);
    const found = (await load())?.documents.find(
      (document) =>
        document.scope === target.scope &&
        relativePath(document) === target.path,
    );
    const existing = found && (await detail(found.id));
    if (!here()) return;
    if (!existing) {
      setMessage(documentErrorText("exists"));
      return;
    }
    setEditor({
      ...current,
      target: { ...target, id: existing.document.id },
      revisions: existing.revisions,
      conflict: {
        revision: existing.document.revision,
        content: existing.content ?? "",
      },
    });
    setMessage("A file already exists there. Nothing was saved.");
  }

  async function rename(current: Editor) {
    const result = await documentRequest<{ document: DocumentSummary }>(
      "POST",
      `/api/documents/${current.target.id}/rename${query}`,
      { to: renameTo, expectedRevision: current.revision },
    );
    if (!here()) return;
    if (result.ok) {
      await opened(current, result.data.document, "Renamed.", current.saved);
    } else refuse(result.error, current);
  }

  async function view(id: string, seq: number) {
    const result = await documentRequest<{ content: string }>(
      "GET",
      `/api/documents/${id}/revisions/${seq}${query}`,
    );
    if (!here()) return;
    if (result.ok) setViewed({ seq, content: result.data.content });
    else setMessage(documentErrorText(result.error.code));
  }

  /** Whether the command succeeded for the project still shown. */
  async function command(path: string, body: unknown, note: string) {
    const result = await documentRequest("POST", `${path}${query}`, body);
    await load();
    if (!here()) return false;
    if (result.ok) setMessage(note);
    else if (result.error.reasons?.length) {
      setMessage(
        `Still in conflict: ${result.error.reasons.join(", ").replaceAll("_", " ")}. Change the files, then resolve again.`,
      );
    } else setMessage(documentErrorText(result.error.code));
    return result.ok;
  }

  async function copyPreferences() {
    const result = await documentRequest<{
      created: string[];
      unmarked: string[];
    }>("POST", `/api/documents/preferences/copy${query}`);
    await load();
    if (!here()) return;
    if (!result.ok) setMessage(documentErrorText(result.error.code));
    else if (result.data.created.length === 0) {
      setMessage(
        "Nothing new was created. The list shows which files exist and whether they go with chat turns.",
      );
    } else if (result.data.unmarked.length > 0) {
      setMessage(
        `Copied without the preference mark, so chat turns leave out: ${result.data.unmarked.join(", ")}. Mark below.`,
      );
    } else setMessage("Copied preferences where this project had none.");
  }

  const project = projects.find((entry) => entry.id === list?.projectId);
  const indexNote = (id: string | null) => {
    const found = list?.documents.find((d) => d.id === id);
    const state = found?.indexState;
    if (state === "indexed" && found?.partial)
      return <span> · search covers only the first part (size limit)</span>;
    if (state === "pending") return <span> · search index pending</span>;
    if (state === "failed") return <span> · search index failed</span>;
    return null;
  };
  const at = (
    documents: DocumentSummary[] | undefined,
    slot: { scope: string; path: string },
  ) =>
    documents?.find(
      (document) =>
        document.scope === slot.scope && relativePath(document) === slot.path,
    );
  const slots = SLOTS.map((slot) => {
    const conflict = at(list?.conflicts, slot);
    const gone = at(list?.missing, slot);
    const found = at(list?.documents, slot);
    return {
      ...slot,
      id: found?.id ?? gone?.id ?? null,
      state: conflict ? "in conflict" : !found && gone ? "missing" : null,
    };
  });
  const other = (document: DocumentSummary, state: string | null) => ({
    id: document.id,
    scope: document.scope,
    path: relativePath(document),
    title: document.title,
    state,
  });
  const others = [
    ...(list?.documents ?? []).map((document) => other(document, null)),
    ...(list?.missing ?? []).map((document) => other(document, "missing")),
  ].filter((entry) => !slots.some((slot) => slot.id === entry.id));

  return (
    <div className="onboarding documents">
      <div className="page-heading">
        <h1>Documents</h1>
        <p>
          Markdown files in your workspace. The files are the source of truth.
        </p>
      </div>

      <p className="form-message" role="status">
        {message}
      </p>
      {list && !list.watcher.watching && (
        <p role="alert">
          File watching is unavailable. Changes made outside the app appear
          after a periodic scan or a reindex.
        </p>
      )}
      {list?.watcher.failed && (
        <p role="alert">The last scan failed. Reindex to try again.</p>
      )}

      {projectsFailed && (
        <p role="alert">
          The projects could not be loaded.{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => void loadProjects()}
          >
            Retry
          </button>
        </p>
      )}

      <section className="panel detail-panel" aria-labelledby="files-heading">
        <h2 id="files-heading">Files</h2>
        <label>
          Project{" "}
          <select
            value={projectId}
            onChange={(event) => {
              if (!mayLeave()) return;
              selected.current = event.target.value;
              setEditor(null);
              setList(null);
              setListError("");
              setMessage("");
              setProjectId(event.target.value);
              // Keeps the address and the sidebar links on this project.
              window.history.replaceState(
                null,
                "",
                `/documents?project=${event.target.value}`,
              );
            }}
          >
            {projects.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>
        {listError && (
          <p role="alert">
            {listError}{" "}
            <button
              type="button"
              className="link-button"
              onClick={() => void load()}
            >
              Retry
            </button>
          </p>
        )}
        {!list ? (
          !listError && !projectsFailed && <p>Loading…</p>
        ) : (
          <ul className="document-list">
            {[...slots, ...others].map((target) => (
              <li key={target.id ?? target.path}>
                <button
                  type="button"
                  className="link-button"
                  // A save or other action ends first, so its message belongs
                  // to the file shown.
                  disabled={waiting || target.state === "in conflict"}
                  onClick={() => {
                    if (mayLeave()) void show(target);
                  }}
                >
                  {target.title}
                </button>{" "}
                <code>{target.path}</code>
                {target.state ? (
                  <span> · {target.state}</span>
                ) : (
                  !target.id && <span> · not created</span>
                )}
                {indexNote(target.id)}
              </li>
            ))}
          </ul>
        )}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!mayLeave()) return;
            void show({
              title: newPath,
              scope: "project",
              path: newPath,
              id: null,
            });
          }}
        >
          <label>
            New file{" "}
            <input
              value={newPath}
              disabled={!ready}
              placeholder="knowledge/notes.md"
              size={32}
              onChange={(event) => setNewPath(event.target.value)}
              required
            />
          </label>{" "}
          <button type="submit" className="secondary-button" disabled={waiting}>
            Start
          </button>
        </form>
        <div className="onboarding-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={waiting}
            onClick={() =>
              void act(() =>
                command("/api/documents/reindex", undefined, "Reindexed."),
              )
            }
          >
            Reindex
          </button>
          {project && !project.isInitial && (
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void act(copyPreferences)}
            >
              Copy preferences from the initial project
            </button>
          )}
        </div>
        {project && !project.isInitial && (
          <p>
            A copy follows the original while both have the same text. Copied
            files that are new here are marked as preferences: they go with each
            chat turn of this project to the provider then chosen, unless you
            leave them out or they are over the size limit. Editing one starts a
            new provider session.
          </p>
        )}
      </section>

      {list && (
        <ContextSettingsPanel
          key={`${list.projectId}:${list.documents.map((d) => d.revision).join()}`}
          projectId={list.projectId}
        />
      )}

      {editor && (
        <section
          className="panel detail-panel"
          aria-labelledby="editor-heading"
        >
          <h2 id="editor-heading" ref={editorHeading} tabIndex={-1}>
            {editor.target.title}
          </h2>
          {editor.missing && (
            <p>The file is missing. Its history is kept below.</p>
          )}
          <textarea
            className="document-editor"
            aria-label="Markdown text"
            rows={16}
            value={editor.text}
            onChange={(event) =>
              setEditor({ ...editor, text: event.target.value })
            }
          />
          {editor.conflict ? (
            <div className="document-conflict">
              <h3>Current text of the file</h3>
              <MarkdownPreview
                label="Current text of the file"
                text={editor.conflict.content}
              />
              <p>Your text is still in the editor above.</p>
              <div className="onboarding-actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => void act(() => show(editor.target))}
                >
                  Discard my text
                </button>
                <button
                  type="button"
                  className="primary-button"
                  disabled={busy}
                  onClick={() =>
                    void act(() => save(editor, editor.conflict!.revision))
                  }
                >
                  Replace the current text with mine
                </button>
              </div>
            </div>
          ) : (
            <div className="onboarding-actions">
              <button
                type="button"
                className="primary-button"
                disabled={busy || editor.missing}
                onClick={() => void act(() => save(editor, editor.revision))}
              >
                Save
              </button>
            </div>
          )}
          {editor.target.id && !editor.missing && (
            <div className="onboarding-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={() => {
                  if (!mayLeave()) return;
                  void act(async () => {
                    // The editor stays open if the file is still searched.
                    if (
                      await command(
                        `/api/documents/${editor.target.id}/exclude`,
                        undefined,
                        "Excluded. The file is kept.",
                      )
                    )
                      setEditor(null);
                  });
                }}
              >
                Exclude from search
              </button>
            </div>
          )}
          <h3>Preview</h3>
          <MarkdownPreview label="Preview" text={editor.text} />
          {editor.target.id &&
            !editor.missing &&
            editor.target.scope === "project" && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void act(() => rename(editor));
                }}
              >
                <label>
                  Path{" "}
                  <input
                    value={renameTo}
                    size={32}
                    onChange={(event) => setRenameTo(event.target.value)}
                    required
                  />
                </label>{" "}
                <button
                  type="submit"
                  className="secondary-button"
                  disabled={busy}
                >
                  Rename
                </button>
              </form>
            )}
          {editor.target.id &&
            editor.revision &&
            !editor.missing &&
            list &&
            editor.target.scope === "project" && (
              <p>
                <a
                  className="provider-link"
                  href={`/memory?project=${list.projectId}&document=${editor.target.id}&revision=${editor.revision}`}
                >
                  Propose as knowledge from the saved revision
                </a>
              </p>
            )}
          {editor.revisions.length > 0 && (
            <>
              <h3>History</h3>
              <ul className="document-list">
                {editor.revisions.map((revision) => (
                  <li key={revision.seq}>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => void view(editor.target.id!, revision.seq)}
                    >
                      Revision {revision.seq}
                    </button>{" "}
                    {revision.origin},{" "}
                    {new Date(revision.createdAt).toLocaleString()}
                  </li>
                ))}
              </ul>
            </>
          )}
          {viewed && (
            <>
              <h3>Revision {viewed.seq}</h3>
              <MarkdownPreview
                label={`Revision ${viewed.seq}`}
                text={viewed.content}
              />
            </>
          )}
        </section>
      )}

      {list && list.excluded.length > 0 && (
        <section
          className="panel detail-panel"
          aria-labelledby="excluded-heading"
        >
          <h2 id="excluded-heading">Excluded</h2>
          <p>These files are kept but not searched or opened here.</p>
          <ul className="document-list">
            {list.excluded.map((document) => (
              <li key={document.id}>
                <code>{relativePath(document)}</code>{" "}
                <button
                  type="button"
                  className="link-button"
                  disabled={busy}
                  onClick={() =>
                    void act(() =>
                      command(
                        `/api/documents/${document.id}/include`,
                        undefined,
                        "Included again.",
                      ),
                    )
                  }
                >
                  Include {document.title} again
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {list && list.conflicts.length > 0 && (
        <section
          className="panel detail-panel"
          aria-labelledby="conflicts-heading"
        >
          <h2 id="conflicts-heading">Conflicts</h2>
          <p>
            Each stays unavailable until you resolve it. Resolving keeps the
            document where it is recorded and releases the other locations
            listed with it; files there then count as separate documents.
          </p>
          <ul className="document-list">
            {list.conflicts.map((document) => (
              <li key={document.id}>
                <code>{document.path}</code>{" "}
                <button
                  type="button"
                  className="link-button"
                  disabled={busy}
                  onClick={() =>
                    void act(() =>
                      command(
                        `/api/documents/${document.id}/resolve`,
                        { release: document.release },
                        "Resolved.",
                      ),
                    )
                  }
                >
                  Resolve {document.path}
                </button>
                {document.locations.length > 0 && (
                  <ul aria-label={`Released for ${document.path}`}>
                    {document.locations.map((location) => (
                      <li key={location}>
                        <code>{location}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {list && list.problems.length > 0 && (
        <section
          className="panel detail-panel"
          aria-labelledby="problems-heading"
        >
          <h2 id="problems-heading">Scan problems</h2>
          <p>
            These files are unavailable until repaired, apart from front matter
            problems. Unassigned files can be moved into this project.
          </p>
          <ul className="document-list">
            {list.problems.map((problem) => (
              <li key={`${problem.path}:${problem.reason}`}>
                <code>{problem.path}</code>{" "}
                {problemText[problem.reason] ??
                  problem.reason.replaceAll("_", " ")}
                {problem.completable && (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="link-button"
                      disabled={busy}
                      onClick={() =>
                        void act(() =>
                          command(
                            "/api/documents/complete",
                            { path: problem.path },
                            "Completed the move.",
                          ),
                        )
                      }
                    >
                      Keep only {problem.path}
                    </button>
                  </>
                )}
                {problem.assignable && (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="link-button"
                      disabled={busy}
                      onClick={() =>
                        void act(() =>
                          command(
                            "/api/documents/assign",
                            { path: problem.path, folder: "knowledge" },
                            "Moved into this project's knowledge folder.",
                          ),
                        )
                      }
                    >
                      Move {problem.path} to this project
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
