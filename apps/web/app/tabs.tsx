"use client";

import type { ReactNode } from "react";

/** Tabs reached with the arrow keys. */
export function Tabs<Tab extends string>({
  label,
  names,
  selected,
  onSelect,
  message,
  frozen = false,
  panel,
}: {
  label: string;
  names: Record<Tab, string>;
  selected: Tab;
  onSelect: (tab: Tab) => void;
  /** The result of the last change, between the tabs and the panel. */
  message: string;
  /** Turns off every control of the panels; the page says why. */
  frozen?: boolean;
  panel: (tab: Tab) => ReactNode;
}) {
  const tabs = Object.keys(names) as Tab[];

  function arrows(key: string) {
    const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const next =
      tabs[(tabs.indexOf(selected) + step + tabs.length) % tabs.length]!;
    onSelect(next);
    document.getElementById(`tab-${next}`)?.focus();
  }

  return (
    <>
      <div role="tablist" aria-label={label} className="filter-row">
        {tabs.map((name) => (
          <button
            key={name}
            id={`tab-${name}`}
            type="button"
            role="tab"
            className="secondary-button"
            aria-selected={selected === name}
            aria-controls={`panel-${name}`}
            tabIndex={selected === name ? 0 : -1}
            onClick={() => onSelect(name)}
            onKeyDown={(event) => arrows(event.key)}
          >
            {names[name]}
          </button>
        ))}
      </div>
      <p className="form-message" role="status">
        {message}
      </p>
      {/* Panels stay mounted, so typed text survives a tab change. */}
      {tabs.map((name) => (
        <div
          key={name}
          id={`panel-${name}`}
          role="tabpanel"
          aria-labelledby={`tab-${name}`}
          hidden={selected !== name}
        >
          <fieldset className="panel-controls" disabled={frozen}>
            {panel(name)}
          </fieldset>
        </div>
      ))}
    </>
  );
}
