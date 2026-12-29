"use client";

import { useRef, useState } from "react";
import { errorText, opportunityRequest } from "../../src/opportunities/client";
import { ROW_PROBLEMS, type ImportPreview } from "../../src/ventures/client";

const MAX_BYTES = 256 * 1024;

/** Shows what a file would add. Nothing is saved until the owner imports it. */
export function ImportPanel({
  path,
  query,
  onImported,
}: {
  path: string;
  query: string;
  onImported: (added: number) => Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [csv, setCsv] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);

  const send = <T,>(body: object) =>
    opportunityRequest<T>("POST", `${path}/actions${query}`, body);

  function clear() {
    setCsv("");
    setPreview(null);
  }

  async function check(text: string) {
    setBusy(true);
    setPreview(null);
    const result = await send<ImportPreview>({
      action: "preview_import",
      csv: text,
    });
    if (result.ok) {
      setCsv(text);
      setPreview(result.data);
    } else setProblem(errorText(result.error.code));
    setBusy(false);
  }

  async function choose(file: File | undefined) {
    setProblem("");
    setPreview(null);
    if (!file) return;
    // Choosing the same file again, once corrected, must count as a change.
    if (input.current) input.current.value = "";
    setName(file.name);
    if (file.size > MAX_BYTES) return setProblem(errorText("file_too_large"));
    try {
      const bytes = await file.arrayBuffer();
      await check(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      setProblem("The file could not be read as UTF-8 text.");
    }
  }

  async function apply() {
    setBusy(true);
    setProblem("");
    const result = await send<{ added: number }>({
      action: "apply_import",
      csv,
      plan: preview!.plan,
    });
    setBusy(false);
    if (result.ok) {
      clear();
      return onImported(result.data.added);
    }
    // Show what the file would do now.
    await check(csv);
    setProblem(errorText(result.error.code));
  }

  const added =
    preview?.rows.flatMap((row) => (row.status === "add" ? [row] : [])) ?? [];
  const known = preview?.rows.filter((row) => row.status === "known") ?? [];
  const refused =
    preview?.rows.flatMap((row) => (row.status === "refused" ? [row] : [])) ??
    [];
  const blocked =
    refused.length > 0
      ? "Correct the refused rows in the file and choose it again. Nothing is imported until every row is accepted."
      : added.length === 0
        ? "Every row is recorded already."
        : "";

  return (
    <div className="opportunity-form">
      <label>
        Import values from a CSV file (at most 1000 rows, 256 KiB)
        <input
          ref={input}
          type="file"
          accept=".csv,text/csv"
          disabled={busy}
          onChange={(event) => void choose(event.target.files?.[0])}
        />
      </label>
      <p>
        Columns: metric, unit, period_start, period_end, kind, amount, source.
        The metrics must exist already.
      </p>
      <p className="form-message" role="alert">
        {problem && `${name}: ${problem}`}
      </p>
      {preview && (
        <section aria-label="Import preview">
          <h3>Preview of {name}: nothing is saved yet</h3>
          <p role="status">
            To add: {added.length}. Recorded already: {known.length}. Refused:{" "}
            {refused.length}.
          </p>
          {refused.length > 0 && (
            <ul>
              {refused.map((row) => (
                <li key={row.line}>
                  Line {row.line}: {ROW_PROBLEMS[row.reason]}
                </li>
              ))}
            </ul>
          )}
          {added.length > 0 && (
            <details>
              <summary>Values to add</summary>
              <ul>
                {added.map((row) => (
                  <li key={row.line}>
                    Line {row.line}: {row.metric}, {row.period}, {row.kind}:{" "}
                    {row.amount} {row.unit}. Source: {row.value.source}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {blocked && <p id="import-blocked">{blocked}</p>}
          <div className="onboarding-actions">
            <button
              type="button"
              className="primary-button"
              disabled={busy || blocked !== ""}
              aria-describedby={blocked ? "import-blocked" : undefined}
              onClick={() => void apply()}
            >
              Import values
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={clear}
            >
              Cancel
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
