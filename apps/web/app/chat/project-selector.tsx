"use client";

import { FolderPlus } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { chatRequest, requestErrorText } from "../../src/chat/client";
import { useReady } from "../use-ready";

/** Opens a project's chat as a new page, so nothing from the last one stays. */
function openProject(id: string, path: string) {
  window.location.assign(`${path}?project=${encodeURIComponent(id)}`);
}

export function ProjectSelector({
  projects,
  current,
  path = "/chat",
}: {
  projects: { id: string; name: string }[];
  /** The shown project's ID. */
  current: string;
  /** The page a chosen project opens. */
  path?: string;
}) {
  const ready = useReady();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [inherit, setInherit] = useState(true);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  // Kept across retries, so a repeated request creates one project.
  const id = useRef<string | null>(null);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || pending) return;
    setPending(true);
    setMessage("");
    id.current ??= crypto.randomUUID();
    const result = await chatRequest("POST", "/api/projects", {
      id: id.current,
      name: name.trim(),
      inherit,
    });
    if (result.ok) return openProject(id.current, path);
    if (result.status === 409) id.current = null;
    setPending(false);
    setMessage(requestErrorText(result));
  }

  return (
    <div className="project-selector">
      <label>
        <span>Project</span>
        <select
          value={current}
          disabled={!ready}
          onChange={(event) => openProject(event.target.value, path)}
        >
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="link-button"
        aria-expanded={creating}
        disabled={!ready}
        onClick={() => setCreating(!creating)}
      >
        <FolderPlus size={15} aria-hidden="true" /> New project
      </button>
      {creating && (
        <form onSubmit={(event) => void create(event)}>
          <label>
            <span>Project name</span>
            <input
              value={name}
              maxLength={100}
              required
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={inherit}
              onChange={(event) => setInherit(event.target.checked)}
            />{" "}
            Start with my profile and preferences
          </label>
          <button type="submit" className="secondary-button" disabled={pending}>
            {pending ? "Creating…" : "Create"}
          </button>
        </form>
      )}
      <span className="form-message" role="status">
        {message}
      </span>
    </div>
  );
}
