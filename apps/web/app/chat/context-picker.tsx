import { useEffect, useState } from "react";
import { requestErrorText } from "../../src/chat/client";
import {
  contextRequest,
  sizeText,
  type ContextSettings,
} from "../../src/context/client";

export type ContextChoice = {
  add: string[];
  leaveOut: string[];
  /** Not to add documents that match the message. Absent: they are added. */
  onlyChosen?: boolean;
  /** Names of added documents, for when one is no longer listed. */
  titles: Record<string, string>;
};

export const noContextChoice: ContextChoice = {
  add: [],
  leaveOut: [],
  titles: {},
};

/** A stored choice, or null when it cannot be read. */
export function parseChoice(stored: string): ContextChoice | null {
  const texts = (value: unknown) =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string");
  try {
    const choice = JSON.parse(stored) as ContextChoice;
    return texts(choice.add) &&
      texts(choice.leaveOut) &&
      texts(choice.add.map((id) => choice.titles[id]))
      ? choice
      : null;
  } catch {
    return null;
  }
}

/**
 * What the current settings allow of the owner's choice, and a note naming
 * each entry they do not. The choice itself is kept, so a document that stops
 * being a constraint is left out again.
 */
function applicable(settings: ContextSettings, choice: ContextChoice) {
  const marks = new Map(settings.marks.map((m) => [m.documentId, m]));
  const offered = new Set(settings.documents.map((d) => d.documentId));
  const required = choice.leaveOut.filter(
    (id) => marks.get(id)?.role === "constraint",
  );
  const gone = choice.add.filter((id) => !offered.has(id) && !marks.has(id));
  return {
    choice: {
      ...choice,
      add: choice.add.filter((id) => !gone.includes(id)),
      leaveOut: choice.leaveOut.filter((id) => !required.includes(id)),
    },
    note: [
      ...required.map(
        (id) =>
          `"${marks.get(id)!.title}", which you left out, is now a constraint and will be included when you send. To leave it out, unmark it on the Documents page first.`,
      ),
      ...gone.map(
        (id) =>
          `"${choice.titles[id]}", which you added, is no longer available and will not be included.`,
      ),
    ].join(" "),
  };
}

/** The project's context settings, and the draft's choice as they allow it. */
export function useContextChoice({
  projectId,
  draft,
  choice,
  refresh,
}: {
  projectId: string;
  draft: string;
  choice: ContextChoice;
  /** Changes when the settings may have changed. */
  refresh: string;
}) {
  const [loaded, setLoaded] = useState<{
    draft: string;
    settings: ContextSettings;
  } | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    void contextRequest(projectId).then((result) => {
      if (!current) return;
      if (result.ok) {
        setLoaded({ draft, settings: result.data });
        setError("");
      } else setError(requestErrorText(result));
    });
    return () => {
      current = false;
    };
  }, [projectId, draft, refresh]);

  // Settings read for another draft may be old.
  const shown =
    loaded?.draft === draft
      ? applicable(loaded.settings, choice)
      : { choice, note: "" };

  /**
   * The choice to send, from settings read now. Null when they change what the
   * page showed of it: the owner sees the new state and sends again.
   */
  async function confirm(stillShown: () => boolean) {
    if (choice.add.length + choice.leaveOut.length === 0) return choice;
    const result = await contextRequest(projectId);
    // Unreadable settings: the server refuses what is not allowed.
    if (!result.ok) return choice;
    if (stillShown()) {
      setLoaded({ draft, settings: result.data });
      setError("");
    }
    const now = applicable(result.data, choice).choice;
    return JSON.stringify(now) === JSON.stringify(shown.choice) ? now : null;
  }

  return { settings: loaded?.settings ?? null, error, ...shown, confirm };
}

/** The documents of the settings, those always offered, and what is included. */
function planned(settings: ContextSettings, choice: ContextChoice) {
  const byId = new Map(
    [
      ...settings.documents,
      ...(settings.profile ? [settings.profile] : []),
    ].map((d) => [d.documentId, d]),
  );
  const standing = [
    ...settings.marks.map(({ documentId, role, title }) => ({
      documentId,
      role,
      title,
    })),
    ...(settings.ownerProfile && settings.profile
      ? [{ ...settings.profile, role: "owner profile" }]
      : []),
  ];
  const marked = new Set(standing.map((item) => item.documentId));
  const others = settings.documents.filter((d) => !marked.has(d.documentId));
  const included = [
    ...standing
      .filter((item) => !choice.leaveOut.includes(item.documentId))
      .map((item) => byId.get(item.documentId)),
    ...others
      .filter((d) => choice.add.includes(d.documentId))
      .map((d) => byId.get(d.documentId)),
  ].filter((d) => d !== undefined);
  return { byId, standing, others, included };
}

/** The IDs of the documents the picker shows as included. */
export const includedDocuments = (
  settings: ContextSettings,
  choice: ContextChoice,
) => planned(settings, choice).included.map((d) => d.documentId);

/** What the next turn includes, and the owner's changes for that turn only. */
export function ContextPicker({
  settings,
  error,
  choice,
  locked,
  overLimit = "what does not fit is left out, and constraints that do not fit stop the turn.",
  automatic = false,
  onChange,
  onToggle,
}: {
  settings: ContextSettings | null;
  error: string;
  choice: ContextChoice;
  /** A message is being prepared with this choice, so it must not change. */
  locked: boolean;
  /** What happens when the documents do not fit. */
  overLimit?: string;
  /** Whether the app may add documents that match the message. */
  automatic?: boolean;
  onChange: (update: (choice: ContextChoice) => ContextChoice) => void;
  /** The list was opened or closed. */
  onToggle: () => void;
}) {
  const [filter, setFilter] = useState("");
  if (error) return <p className="sent-history">Context: {error}</p>;
  if (!settings) return <p className="sent-history">Loading context…</p>;

  const { byId, standing, others, included } = planned(settings, choice);
  const bytes = included.reduce((sum, d) => sum + d.size, 0);
  const over =
    included.length > settings.limits.documents ||
    bytes > settings.limits.bytes;
  // The filter hides only documents that are not ticked.
  const wanted = filter.trim().toLowerCase();
  const listed = others.filter(
    (d) =>
      !wanted ||
      choice.add.includes(d.documentId) ||
      d.title.toLowerCase().includes(wanted),
  );
  const toggle = (ids: string[], id: string, on: boolean) =>
    on ? [...ids, id] : ids.filter((entry) => entry !== id);
  const row = (
    documentId: string,
    title: string,
    role: string,
    checked: boolean,
    disabled: boolean,
    set: (on: boolean) => void,
  ) => {
    const size = byId.get(documentId)?.size;
    return (
      <li key={documentId}>
        <label>
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled || locked}
            onChange={(event) => set(event.target.checked)}
          />{" "}
          {title} · {role} ·{" "}
          {size === undefined ? "not available" : sizeText(size)}
          {role === "constraint" && " · always included"}
        </label>
      </li>
    );
  };

  // Plain text, with nothing to open, when there is nothing to choose.
  if (standing.length === 0 && others.length === 0)
    return <p className="sent-history">Context: no documents to include.</p>;

  return (
    <details className="history-picker" onToggle={onToggle}>
      <summary>
        Context: {included.length}{" "}
        {included.length === 1 ? "document" : "documents"}, {sizeText(bytes)}
        {automatic && !choice.onlyChosen && ", and what matches your message"}
      </summary>
      {automatic && (
        <label>
          <input
            type="checkbox"
            checked={!choice.onlyChosen}
            disabled={locked}
            onChange={(event) => {
              const onlyChosen = !event.target.checked;
              onChange((kept) => ({ ...kept, onlyChosen }));
            }}
          />{" "}
          Also add this project’s research and documents that match the message
        </label>
      )}
      {over && (
        <p role="alert">
          Over the limit of {settings.limits.documents} documents and{" "}
          {sizeText(settings.limits.bytes)}: {overLimit}
        </p>
      )}
      {others.length > 0 && (
        <>
          <label>
            Filter documents by title
            <input
              type="search"
              maxLength={200}
              value={filter}
              aria-describedby="context-filter-count"
              onChange={(event) => setFilter(event.target.value)}
            />
          </label>
          <p id="context-filter-count" role="status">
            {wanted
              ? `${listed.length} of ${others.length} other documents shown; ticked ones stay shown.`
              : ""}
          </p>
        </>
      )}
      <ul role="list">
        {standing.map((item) =>
          row(
            item.documentId,
            item.title,
            item.role,
            !choice.leaveOut.includes(item.documentId),
            item.role === "constraint",
            (on) =>
              onChange((kept) => ({
                ...kept,
                add: toggle(kept.add, item.documentId, false),
                leaveOut: toggle(kept.leaveOut, item.documentId, !on),
              })),
          ),
        )}
        {listed.map((d) =>
          row(
            d.documentId,
            d.title,
            choice.add.includes(d.documentId)
              ? "added for this turn"
              : "not included",
            choice.add.includes(d.documentId),
            false,
            (on) =>
              onChange((kept) => ({
                ...kept,
                add: toggle(kept.add, d.documentId, on),
                leaveOut: toggle(kept.leaveOut, d.documentId, false),
                titles: { ...kept.titles, [d.documentId]: d.title },
              })),
          ),
        )}
      </ul>
    </details>
  );
}
