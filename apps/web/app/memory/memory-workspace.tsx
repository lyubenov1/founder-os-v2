"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  knowledgeErrorText,
  knowledgeRequest,
  type ProposalDetail,
  type ProposalSourceText,
  type ProposalSummary,
} from "../../src/knowledge/client";
import { contextRequest } from "../../src/context/client";
import { documentAt, pathInProject } from "../../src/documents/client";
import { Revealed } from "./revealed";
import { ProposalForm, kindLabels, type Draft } from "./proposal-form";
import { ProposalReview, stateLabels, type Action } from "./proposal-review";
import { useProjects } from "../use-projects";
import { useReady } from "../use-ready";

type Source =
  | { messageId: string }
  | { documentId: string; sha256: string }
  | {
      record: "insight" | "decision" | "experiment" | "claim";
      id: string;
      seq?: number;
    }
  | undefined;

export function MemoryWorkspace({
  initialProjectId = "",
  from,
}: {
  initialProjectId?: string;
  from?: Source;
}) {
  const { projects, projectId, setProjectId, projectsFailed, loadProjects } =
    useProjects(initialProjectId);
  const ready = useReady();
  const [state, setState] = useState("");
  const [kind, setKind] = useState("");
  const [proposals, setProposals] = useState<ProposalSummary[] | null>(null);
  const [detail, setDetail] = useState<ProposalDetail | null>(null);
  const [editing, setEditing] = useState(false);
  const [source, setSource] = useState(from);
  const [quoted, setQuoted] = useState<ProposalSourceText | null>(null);
  /** The source as it is now, if it changed while the form was open. */
  const [changed, setChanged] = useState("");
  /** The same for a proposal that got a newer version while it was edited. */
  const [newer, setNewer] = useState("");
  const [failed, setFailed] = useState({
    list: false,
    source: false,
  });
  const [refresh, setRefresh] = useState(0);
  const [message, setMessage] = useState("");
  /**
   * A document just created that no turn gets unless it is marked, or "" when
   * its mark could not be checked.
   */
  const [unmarked, setUnmarked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Answers about another project or proposal are dropped. */
  const latest = useRef(0);
  const selected = useRef(projectId);
  /** Names the open form, so a repeated request is stored once. */
  const newId = useRef<string>(undefined);
  /** Which open form holds changes that are not sent yet. */
  const typed = useRef({ create: false, version: false });

  /** Asks before typed text would be dropped. */
  const mayDrop = (...forms: ("create" | "version")[]) =>
    !forms.some((form) => typed.current[form]) ||
    window.confirm("Discard your unsaved text?");

  const fail = (part: keyof typeof failed, value: boolean) =>
    setFailed((now) => ({ ...now, [part]: value }));

  useEffect(() => {
    selected.current = projectId;
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    let dropped = false;
    void knowledgeRequest<{ proposals: ProposalSummary[] }>(
      projectId,
      "",
      undefined,
      { ...(state && { state }), ...(kind && { kind }) },
    ).then((result) => {
      // Another project or filter was chosen meanwhile.
      if (dropped) return;
      fail("list", !result.ok);
      setProposals(result.ok ? result.data.proposals : null);
    });
    return () => {
      dropped = true;
    };
  }, [projectId, state, kind, refresh]);

  const readSource = useCallback(
    (project: string, from: NonNullable<Source>) =>
      knowledgeRequest<ProposalSourceText>(
        project,
        "/source",
        undefined,
        "record" in from
          ? {
              record: from.record,
              id: from.id,
              ...(from.seq !== undefined && { seq: String(from.seq) }),
            }
          : "messageId" in from
            ? { message: from.messageId }
            : { document: from.documentId, revision: from.sha256 },
      ),
    [],
  );

  const loadSource = useCallback(async () => {
    if (!projectId || !source) return;
    fail("source", false);
    const result = await readSource(projectId, source);
    if (selected.current !== projectId) return;
    if (result.ok) setQuoted(result.data);
    else if (result.code === "not_found")
      setMessage(knowledgeErrorText("source_unavailable"));
    else fail("source", true);
  }, [projectId, source, readSource]);

  useEffect(() => {
    void loadSource();
  }, [loadSource]);

  /** Ends the new proposal; a reload does not start it again. */
  function closeForm() {
    setSource(undefined);
    setQuoted(null);
    setChanged("");
    fail("source", false);
    newId.current = undefined;
    typed.current.create = false;
    window.history.replaceState(null, "", `/memory?project=${projectId}`);
  }

  async function open(id: string) {
    setUnmarked(null);
    const ticket = ++latest.current;
    typed.current.version = false;
    setEditing(false);
    setNewer("");
    const result = await knowledgeRequest<ProposalDetail>(projectId, `/${id}`);
    if (ticket !== latest.current) return;
    if (result.ok) setDetail(result.data);
    else setMessage(knowledgeErrorText(result.code));
  }

  /** Sends a change, then shows the proposal as the server now has it. */
  async function send(path: string, body: unknown, done: string, id?: string) {
    setBusy(true);
    setMessage("");
    const result = await knowledgeRequest<{ id: string }>(
      projectId,
      path,
      body,
    );
    setBusy(false);
    // The answer is about a project that is no longer shown.
    if (selected.current !== projectId) return result;
    setMessage(result.ok ? done : knowledgeErrorText(result.code));
    if (result.ok) {
      typed.current.version = false;
      setEditing(false);
    }
    setRefresh((count) => count + 1);
    const shown = result.ok ? result.data.id : id;
    // A refused edit keeps the form and what was typed in it.
    if (shown && !(path.endsWith("/versions") && !result.ok)) await open(shown);
    return result;
  }

  async function create(
    draft: Draft,
    from: NonNullable<Source>,
    read: ProposalSourceText,
  ) {
    newId.current ??= crypto.randomUUID();
    const result = await send(
      "",
      {
        id: newId.current,
        ...draft,
        source: "record" in from ? { ...from, sha256: read.sha256 } : from,
      },
      "Proposal created.",
    );
    if (selected.current !== projectId) return;
    if (result.ok) return closeForm();
    // An earlier try was stored, so this text needs a proposal of its own.
    if (result.code === "request_changed") newId.current = undefined;
    if (result.code !== "review_outdated") return;
    const now = await readSource(projectId, from);
    if (selected.current !== projectId) return;
    if (!now.ok) return setMessage(knowledgeErrorText("source_unavailable"));
    setQuoted(now.data);
    setChanged(now.data.text);
    setMessage(
      "The source has changed. Your text is kept: compare it with the source below, then create again.",
    );
  }

  async function saveVersion(draft: Draft, current: ProposalDetail) {
    const path = `/${current.id}`;
    // Raised when the owner opens something else or cancels.
    const ticket = latest.current;
    const result = await send(
      `${path}/versions`,
      { ...draft, version: current.version },
      "New version saved. Review it before approving.",
      current.id,
    );
    if (result.ok || result.code !== "review_outdated") return;
    if (ticket !== latest.current) return;
    const now = await knowledgeRequest<ProposalDetail>(projectId, path);
    if (ticket !== latest.current) return;
    if (!now.ok) return setMessage(knowledgeErrorText(now.code));
    setDetail(now.data);
    setNewer(now.data.text);
    setMessage(
      "A newer version was saved meanwhile. Your text is kept: compare it with the version below, then save again.",
    );
  }

  /** After a new project document was written, says if it has no mark. */
  async function checkMark(current: ProposalDetail) {
    const { target } = current;
    if (target.mode !== "create" || target.scope !== "project") return;
    const ticket = latest.current;
    const [found, context] = await Promise.all([
      documentAt(projectId, pathInProject(target.path)),
      contextRequest(projectId),
    ]);
    if (ticket !== latest.current || selected.current !== projectId) return;
    if (!found.ok || !found.data || !context.ok) return setUnmarked("");
    const id = found.data.id;
    if (!context.data.marks.some((mark) => mark.documentId === id))
      setUnmarked(id);
  }

  function act(current: ProposalDetail, action: Action, reason: string) {
    const base = `/${current.id}`;
    const { id, version } = current;
    if (action === "edit") {
      typed.current.version = false;
      setEditing(true);
    } else if (action === "approve")
      void send(
        `${base}/decision`,
        {
          decision: "approve",
          version,
          textSha256: current.textSha256,
          path: current.target.path,
          expectedRevision: current.target.expectedRevision,
          reason,
        },
        "Approved and applied.",
        id,
      ).then((result) => {
        if (result.ok) void checkMark(current);
      });
    else if (action === "reject")
      void send(
        `${base}/decision`,
        { decision: "reject", version, reason },
        "Rejected.",
        id,
      );
    else
      void send(
        `${base}/${action}`,
        {},
        action === "undo" ? "Undone." : "Applied.",
        id,
      ).then((result) => {
        if (result.ok && action === "apply") void checkMark(current);
      });
  }

  function draftOf(current: ProposalDetail): Draft {
    const { target } = current;
    const scope = target.scope;
    return {
      text: current.text,
      kind: current.kind,
      reason: current.reason,
      target:
        target.mode === "create"
          ? {
              mode: "create",
              scope,
              path: target.path.replace(/^projects\/[^/]+\//, ""),
              title: target.title,
            }
          : target.mode === "append"
            ? { mode: "append", scope, documentId: target.documentId! }
            : {
                mode: "replace",
                scope,
                documentId: target.documentId!,
                passage: target.passage!,
              },
    };
  }

  return (
    <div className="onboarding documents">
      <div className="page-heading">
        <h1>Knowledge review</h1>
        <p>
          Nothing from a chat, a shared excerpt, an insight, a decision, an
          experiment or a corrected claim reaches your documents until you
          approve it here.
        </p>
      </div>

      <p className="form-message" role="status">
        {busy ? "Working…" : message}
      </p>
      {!busy && unmarked === "" && (
        <p role="note">
          It could not be checked whether later chats get the new document.{" "}
          <a className="provider-link" href={`/documents?project=${projectId}`}>
            Check its mark in Documents
          </a>
        </p>
      )}
      {!busy && unmarked && (
        <p role="note">
          The new document is not marked, so later chats do not get it unless
          you add it to a turn.{" "}
          <a
            className="provider-link"
            href={`/documents?project=${projectId}&document=${unmarked}`}
          >
            Mark it in Documents
          </a>
        </p>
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
      {failed.source && (
        <p role="alert">
          The source of the new proposal could not be loaded.{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => void loadSource()}
          >
            Retry
          </button>
        </p>
      )}

      {source && quoted && (
        <>
          {changed && (
            <section className="panel detail-panel" aria-label="Changed source">
              <h2>The source as it is now</h2>
              <pre className="search-passage" tabIndex={0}>
                <Revealed text={changed} />
              </pre>
            </section>
          )}
          {"record" in source && quoted.author === "model" && (
            <p role="note">
              This may contain a model’s words, unverified. The written text
              will say so.
            </p>
          )}
          {quoted.outside && (
            <p role="note">
              From outside, not verified by FounderOS. The written text will say
              so.
            </p>
          )}
          <ProposalForm
            projectId={projectId}
            heading={`New proposal from: ${quoted.label}`}
            submit="Create proposal"
            busy={busy}
            canShare={"documentId" in source}
            initial={{
              text: quoted.text,
              kind:
                "record" in source
                  ? source.record === "decision"
                    ? "strategy"
                    : "research_note"
                  : "fact",
              reason: "",
              target: { mode: "create", scope: "project", path: "", title: "" },
            }}
            onSubmit={(draft) => void create(draft, source, quoted)}
            onCancel={closeForm}
            onEdit={() => (typed.current.create = true)}
          />
        </>
      )}

      <section className="panel detail-panel" aria-label="Proposals">
        <div className="onboarding-actions">
          <label>
            Project{" "}
            <select
              value={projectId}
              onChange={(event) => {
                if (!mayDrop("create", "version")) return;
                typed.current = { create: false, version: false };
                latest.current += 1;
                setEditing(false);
                setProjectId(event.target.value);
                setProposals(null);
                setDetail(null);
                setSource(undefined);
                setQuoted(null);
                setChanged("");
                fail("source", false);
                newId.current = undefined;
                setMessage("");
                setUnmarked(null);
                window.history.replaceState(
                  null,
                  "",
                  `/memory?project=${event.target.value}`,
                );
              }}
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            State{" "}
            <select
              value={state}
              disabled={!ready}
              onChange={(event) => {
                setProposals(null);
                setState(event.target.value);
              }}
            >
              <option value="">All</option>
              {Object.entries(stateLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Kind{" "}
            <select
              value={kind}
              disabled={!ready}
              onChange={(event) => {
                setProposals(null);
                setKind(event.target.value);
              }}
            >
              <option value="">All</option>
              {Object.entries(kindLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {failed.list ? (
          <p role="alert">
            The proposals could not be loaded.{" "}
            <button
              type="button"
              className="link-button"
              onClick={() => setRefresh((count) => count + 1)}
            >
              Retry
            </button>
          </p>
        ) : proposals === null ? (
          !projectsFailed && <p>Loading…</p>
        ) : proposals.length === 0 ? (
          <p>
            {state || kind
              ? "No proposals match."
              : "No proposals yet. Start one from a chat message, a document, an insight, a decision, an experiment or a corrected claim."}
          </p>
        ) : (
          <ul className="document-list">
            {proposals.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    if (!editing || mayDrop("version")) void open(item.id);
                  }}
                >
                  <Revealed text={item.title} />
                </button>{" "}
                <code>
                  <Revealed text={pathInProject(item.path)} />
                </code>{" "}
                · {stateLabels[item.state]} · {kindLabels[item.kind]}
                {item.author === "model" &&
                  " · may contain a model’s words, unverified"}
                {item.outside &&
                  (item.automatic
                    ? " · saved by the app after web research"
                    : " · from outside, not verified")}
              </li>
            ))}
          </ul>
        )}
      </section>

      {detail && editing && newer && (
        <section className="panel detail-panel" aria-label="Newer version">
          <h2>The version saved meanwhile</h2>
          <pre className="search-passage" tabIndex={0}>
            <Revealed text={newer} />
          </pre>
        </section>
      )}
      {detail && editing && (
        <ProposalForm
          // Not by version: typed text stays when a newer one appears.
          key={detail.id}
          projectId={projectId}
          heading="New version of the proposal"
          submit="Save new version"
          busy={busy}
          canShare={detail.source.documentId !== null}
          initial={draftOf(detail)}
          onSubmit={(draft) => void saveVersion(draft, detail)}
          onEdit={() => (typed.current.version = true)}
          onCancel={() => {
            latest.current += 1;
            typed.current.version = false;
            setEditing(false);
            setNewer("");
          }}
        />
      )}
      {detail && !editing && (
        <ProposalReview
          projectId={projectId}
          key={`${detail.id}:${detail.version}`}
          detail={detail}
          busy={busy}
          onAction={(action, reason) => act(detail, action, reason)}
        />
      )}
    </div>
  );
}
