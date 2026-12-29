"use client";

import { useEffect, useState, type KeyboardEvent } from "react";
import { useModal } from "./use-modal";
import {
  pageHref,
  workspacePages,
  type WorkspacePageId,
} from "./workspace-pages";

/** `href` is null for the one command that stays on the page. */
type Command = { id: string; label: string; href: string | null };

/** What the typed words leave of the commands, and the search for them last. */
export function commandsFor(
  typed: string,
  projectQuery: string,
  current: WorkspacePageId | "onboarding",
): Command[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const all: Command[] = [
    ...workspacePages.map((page) => ({
      id: page.id,
      label: page.label,
      href: pageHref(page, projectQuery, current),
    })),
    { id: "new-chat", label: "New chat", href: `/chat${projectQuery}` },
    { id: "capture", label: "Capture a signal", href: null },
  ];
  const found = all.filter(({ label }) =>
    words.every((word) => label.toLowerCase().includes(word)),
  );
  if (words.length === 0) return found;
  const query = new URLSearchParams(projectQuery);
  query.set("q", typed.trim());
  return [
    ...found,
    {
      id: "search-words",
      label: `Search for “${typed.trim()}”`,
      href: `/search?${query}`,
    },
  ];
}

/** Whether the key press asks for the palette: Cmd+K on a Mac, else Ctrl+K. */
export function opensPalette(
  event: Pick<
    globalThis.KeyboardEvent,
    | "key"
    | "code"
    | "metaKey"
    | "ctrlKey"
    | "altKey"
    | "shiftKey"
    | "repeat"
    | "isComposing"
    | "defaultPrevented"
  >,
  mac: boolean,
) {
  // On a Mac, Ctrl+K in a text field deletes to the end of the line.
  const modifier = mac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  // The key's place counts where the layout has no Latin letters.
  const isK =
    event.key.toLowerCase() === "k" ||
    (event.code === "KeyK" && /^\P{ASCII}$/u.test(event.key));
  return (
    modifier &&
    isK &&
    !event.altKey &&
    !event.shiftKey &&
    !event.repeat &&
    !event.isComposing &&
    !event.defaultPrevented
  );
}

export const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);

/** Mounted only while open. */
export function CommandPalette({
  projectQuery,
  page,
  onCapture,
  onClose,
}: {
  /** Empty, or `?project=…` with the selected project. */
  projectQuery: string;
  /** The page shown now. */
  page: WorkspacePageId | "onboarding";
  onCapture: () => void;
  onClose: () => void;
}) {
  const modal = useModal(onClose);
  const [typed, setTyped] = useState("");
  const [active, setActive] = useState(0);
  const commands = commandsFor(typed, projectQuery, page);

  useEffect(() => {
    document
      .getElementById(`command-${active}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function run(command: Command) {
    modal.close();
    if (command.href === null) onCapture();
    // A page with unsaved text still asks before it is left.
    else window.location.assign(command.href);
  }

  function onKeyDown(event: KeyboardEvent) {
    // Safari ends composing before the Enter that confirms it, marked 229.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step !== undefined) {
      event.preventDefault();
      setActive((active + step + commands.length) % commands.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const command = commands[active];
      if (command) run(command);
    }
  }

  return (
    <dialog
      {...modal.props}
      className="panel decision-dialog command-palette"
      aria-label="Command palette"
    >
      <div className="command-entry">
        <input
          type="text"
          role="combobox"
          aria-label="Go to a page or run a command"
          aria-expanded="true"
          aria-controls="command-list"
          aria-autocomplete="list"
          aria-activedescendant={`command-${active}`}
          placeholder="Type a page, a command or words to search for"
          autoComplete="off"
          spellCheck={false}
          // The search page takes at most this many.
          maxLength={200}
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
        <button
          type="button"
          className="secondary-button"
          onClick={modal.close}
        >
          Close
        </button>
      </div>
      <ul id="command-list" role="listbox" aria-label="Commands">
        {commands.map((command, index) => (
          <li
            key={command.id}
            id={`command-${index}`}
            role="option"
            aria-selected={index === active}
            // Keeps the focus in the field.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => run(command)}
          >
            {command.label}
          </li>
        ))}
      </ul>
    </dialog>
  );
}
