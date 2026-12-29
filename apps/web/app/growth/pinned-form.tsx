"use client";

import { useState } from "react";
import { Refused, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";

/**
 * A form for one version of a record. What is typed belongs to the version
 * shown at that moment and is never sent for a later one.
 */
export function usePinnedForm(
  act: Act,
  version: number,
  build: (
    data: FormData,
    id: string,
    version: number,
  ) => Record<string, unknown>,
) {
  /** The version shown when typing started. */
  const [started, setStarted] = useState<number | null>(null);
  const pinned = started ?? version;
  const form = useAddForm(
    async (input) => {
      const error = await act(input);
      if (!error) setStarted(null);
      return error;
    },
    (data, id) => build(data, id, pinned),
  );
  return {
    ...form,
    version: pinned,
    outdated: pinned !== version,
    onChange: () => {
      setStarted((kept) => kept ?? version);
      form.onChange();
    },
    clear: () => {
      form.clear();
      setStarted(null);
    },
  };
}

/** Sends the form, or says that it belongs to an earlier version. */
export function PinnedSubmit({
  form,
  label,
}: {
  form: ReturnType<typeof usePinnedForm>;
  label: string;
}) {
  if (!form.outdated) {
    return (
      <>
        <button type="submit" className="secondary-button" disabled={form.busy}>
          {label}
        </button>
        <Refused form={form} />
      </>
    );
  }
  return (
    <>
      <p role="alert">
        This changed since you started, so your text cannot be saved for it. It
        is kept here until you discard it.
      </p>
      <button
        type="button"
        className="secondary-button"
        onClick={(event) => {
          event.currentTarget.form?.reset();
          form.clear();
        }}
      >
        Discard my text
      </button>
    </>
  );
}
