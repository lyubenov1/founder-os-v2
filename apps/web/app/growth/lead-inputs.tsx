import {
  CONFIDENCE_LABELS,
  LEAD_LABELS,
  type LeadFields,
} from "../../src/growth/client";
import { text } from "../opportunities/add-form";

const TEXTS = ["buyingSignal", "signalSource", "criteria", "fit"] as const;

/** What the owner observed and judged about a lead. */
export function LeadInputs({ value }: { value?: LeadFields }) {
  const area = (name: (typeof TEXTS)[number]) => (
    <label key={name}>
      {LEAD_LABELS[name]}
      <textarea
        name={name}
        defaultValue={value?.[name]}
        rows={2}
        maxLength={5000}
      />
    </label>
  );
  return (
    <>
      {area("buyingSignal")}
      {area("signalSource")}
      <label>
        {LEAD_LABELS.observedOn}
        <input
          type="date"
          name="observedOn"
          defaultValue={value?.observedOn ?? ""}
        />
      </label>
      {area("criteria")}
      <label>
        {LEAD_LABELS.confidence}
        <select name="confidence" defaultValue={value?.confidence ?? ""}>
          <option value="">Unknown</option>
          {Object.entries(CONFIDENCE_LABELS).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {area("fit")}
    </>
  );
}

export const leadFieldsFrom = (data: FormData) => ({
  ...Object.fromEntries(TEXTS.map((name) => [name, text(data, name)])),
  observedOn: text(data, "observedOn") || null,
  confidence: text(data, "confidence") || null,
});
