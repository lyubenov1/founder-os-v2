"use client";

import { useState } from "react";
import { dateTime } from "../../src/opportunities/client";
import {
  amountText,
  KIND_LABELS,
  type Metric,
  type MetricPeriod,
  type VentureDetail,
} from "../../src/ventures/client";
import { Refused, text, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";
import { EditItem } from "./edit-item";
import { ImportPanel } from "./import-panel";

type Kind = keyof typeof KIND_LABELS;
const KINDS = Object.keys(KIND_LABELS) as Kind[];

function MetricInputs({ value }: { value?: Metric }) {
  return (
    <>
      <label>
        Metric name
        <input
          name="name"
          defaultValue={value?.name}
          required
          maxLength={200}
        />
      </label>
      <label>
        What it measures
        <textarea
          name="meaning"
          defaultValue={value?.meaning}
          rows={2}
          maxLength={5000}
        />
      </label>
    </>
  );
}

const metricFields = (data: FormData) => ({
  name: text(data, "name"),
  meaning: text(data, "meaning"),
});

function AmountInputs({
  metric,
  value,
}: {
  metric: Metric;
  value?: { amount: string | null; source: string } | undefined;
}) {
  return (
    <>
      <label>
        Amount in {metric.currency ?? metric.unit} (leave empty when unknown)
        <input
          name="amount"
          inputMode="decimal"
          maxLength={40}
          defaultValue={value?.amount ?? ""}
        />
      </label>
      <label>
        Source
        <input
          name="source"
          required
          maxLength={1000}
          defaultValue={value?.source}
        />
      </label>
    </>
  );
}

const amountFields = (data: FormData) => ({
  amount: text(data, "amount").trim() || null,
  source: text(data, "source"),
});

/** The current value of one kind, its earlier values and its correction. */
function ValueCell({
  metric,
  period,
  kind,
  act,
}: {
  metric: Metric;
  period: MetricPeriod;
  kind: Kind;
  act: Act;
}) {
  const [current, ...earlier] = period[kind];
  const name = `${kind} for ${period.start} to ${period.end}`;
  if (!current) return <>Not recorded</>;
  return (
    <>
      <strong>{amountText(current.amount, metric)}</strong>
      <p>
        Source: {current.source}. Recorded {dateTime(current.recordedAt)}.
      </p>
      {earlier.length > 0 && (
        <details>
          <summary aria-label={`Earlier values, ${name}`}>
            Earlier values ({earlier.length})
          </summary>
          <ul>
            {earlier.map((value) => (
              <li key={value.version}>
                {amountText(value.amount, metric)}. Source: {value.source}.
                Recorded {dateTime(value.recordedAt)}.
              </li>
            ))}
          </ul>
        </details>
      )}
      <EditItem
        item={{ ...current, revision: current.version }}
        title="Correct"
        label={name}
        request={(data, saved) => ({
          action: "record_value",
          metricId: metric.id,
          periodStart: period.start,
          periodEnd: period.end,
          kind,
          expectedVersion: saved.version,
          ...amountFields(data),
        })}
        inputs={(shown) => <AmountInputs metric={metric} value={shown} />}
        act={act}
      />
    </>
  );
}

function MetricCard({ metric, act }: { metric: Metric; act: Act }) {
  const form = useAddForm(act, (data) => ({
    action: "record_value",
    metricId: metric.id,
    periodStart: text(data, "periodStart"),
    periodEnd: text(data, "periodEnd"),
    kind: text(data, "kind"),
    expectedVersion: 0,
    ...amountFields(data),
  }));
  return (
    <article className="experiment" aria-label={metric.name}>
      <h3>{metric.name}</h3>
      <p className="signal-text">{metric.meaning || "Meaning not recorded"}</p>
      <p>
        {metric.currency === null
          ? `Unit: ${metric.unit}`
          : `Currency: ${metric.currency}`}
      </p>
      <EditItem
        item={metric}
        label={metric.name}
        request={(data, saved) => ({
          action: "edit_metric",
          id: saved.id,
          expectedRevision: saved.revision,
          fields: {
            ...metricFields(data),
            currency: saved.currency,
            unit: saved.unit,
          },
        })}
        inputs={(shown) => <MetricInputs value={shown} />}
        act={act}
      />
      {metric.periods.length === 0 ? (
        <p>No values recorded yet.</p>
      ) : (
        <div
          className="table-scroll metric-values"
          tabIndex={0}
          role="region"
          aria-label={`Values of ${metric.name}`}
        >
          <table>
            <thead>
              <tr>
                <th scope="col">Period</th>
                <th scope="col">Actual</th>
                <th scope="col">Forecast</th>
                <th scope="col">Actual minus forecast</th>
              </tr>
            </thead>
            <tbody>
              {metric.periods.map((period) => (
                <tr key={`${period.start}/${period.end}`}>
                  <th scope="row">
                    {period.start} to {period.end}
                  </th>
                  {KINDS.map((kind) => (
                    <td key={kind}>
                      <ValueCell
                        metric={metric}
                        period={period}
                        kind={kind}
                        act={act}
                      />
                    </td>
                  ))}
                  <td>
                    {period.difference === null
                      ? "Needs both values"
                      : amountText(period.difference, metric)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <details>
        <summary aria-label={`Add a value to ${metric.name}`}>
          Add a value
        </summary>
        <form
          className="opportunity-form"
          onChange={form.onChange}
          onSubmit={form.onSubmit}
        >
          <label>
            Period start
            <input type="date" name="periodStart" required />
          </label>
          <label>
            Period end
            <input type="date" name="periodEnd" required />
          </label>
          <label>
            Actual or forecast
            <select name="kind" required defaultValue="">
              <option value="" disabled>
                Choose…
              </option>
              {KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {KIND_LABELS[kind]}
                </option>
              ))}
            </select>
          </label>
          <AmountInputs metric={metric} />
          <button
            type="submit"
            className="secondary-button"
            disabled={form.busy}
          >
            Record value
          </button>
          <Refused form={form} />
        </form>
      </details>
    </article>
  );
}

function NewMetric({ act }: { act: Act }) {
  const [money, setMoney] = useState(true);
  const form = useAddForm(act, (data, id) => ({
    action: "add_metric",
    id,
    fields: {
      ...metricFields(data),
      currency: money ? text(data, "currency").toUpperCase() : null,
      unit: money ? "" : text(data, "unit"),
    },
  }));
  return (
    <details>
      <summary>New metric</summary>
      <form
        className="opportunity-form"
        onChange={form.onChange}
        onSubmit={form.onSubmit}
      >
        <MetricInputs />
        <label>
          Measured in
          <select
            value={money ? "money" : "unit"}
            onChange={(event) => setMoney(event.target.value === "money")}
          >
            <option value="money">Money</option>
            <option value="unit">Another unit</option>
          </select>
        </label>
        {money ? (
          <label>
            Currency (three letters; it cannot change later)
            <input
              name="currency"
              required
              pattern="[A-Za-z]{3}"
              maxLength={3}
            />
          </label>
        ) : (
          <label>
            Unit, such as % or customers (it cannot change later)
            <input name="unit" required maxLength={50} />
          </label>
        )}
        <button type="submit" className="secondary-button" disabled={form.busy}>
          Add metric
        </button>
        <Refused form={form} />
      </form>
    </details>
  );
}

export function MetricsPanel({
  found,
  act,
  path,
  query,
  onImported,
}: {
  found: VentureDetail;
  act: Act;
  path: string;
  query: string;
  onImported: (added: number) => Promise<void>;
}) {
  return (
    <section className="panel detail-panel" aria-label="Metrics">
      <p>
        Every value is entered by you, for example revenue, MRR, expenses,
        conversion or retention. A correction keeps the earlier value.
      </p>
      {found.metrics.length === 0 && <p>No metrics yet.</p>}
      {found.metrics.map((metric) => (
        <MetricCard key={metric.id} metric={metric} act={act} />
      ))}
      <NewMetric act={act} />
      {found.metrics.length > 0 && (
        <>
          <h2>CSV file</h2>
          <p>
            <a className="provider-link" href={`${path}/export${query}`}>
              Export current values
            </a>
          </p>
          <ImportPanel path={path} query={query} onImported={onImported} />
        </>
      )}
    </section>
  );
}
