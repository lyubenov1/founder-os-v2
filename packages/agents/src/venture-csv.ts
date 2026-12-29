import { textHash } from "./knowledge-change.js";
import { valueSchema } from "./venture-inputs.js";
import {
  parseAmount,
  type MetricKind,
  type StoredValue,
} from "./venture-metrics-rules.js";

/* Metric values as a CSV file: what is written, and what a file would add. */

export const MAX_IMPORT_BYTES = 256 * 1024;
export const MAX_IMPORT_ROWS = 1000;
const COLUMNS = [
  "metric",
  "unit",
  "period_start",
  "period_end",
  "kind",
  "amount",
  "source",
] as const;
/** Written for the reader; an import does not use it. */
const RECORDED = "recorded_at";

/**
 * Where a spreadsheet may see the start of a formula: at the start of a cell,
 * or after a character that it may take for the end of one, also behind quotes.
 * Apostrophes that the text already has are matched too, so that an import can
 * tell them apart.
 */
const FORMULA = /((?:^|[;\t\r\n])"*)(?='*[=+\-@＝＋－＠])/g;
const GUARDED = /((?:^|[;\t\r\n])"*)'(?='*[=+\-@＝＋－＠])/g;
const NUMBER = /^-?\d+(\.\d+)?$/;

/** One cell. An apostrophe before a sign keeps text from running as a formula. */
function cell(value: string) {
  const safe = NUMBER.test(value) ? value : value.replace(FORMULA, "$1'");
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
/** The text a cell was written from. */
const plain = (value: string) => value.replace(GUARDED, "$1");

export type CsvMetric = {
  id: string;
  name: string;
  currency: string | null;
  unit: string;
};

export function writeCsv(rows: { metric: CsvMetric; value: StoredValue }[]) {
  const lines = [
    [...COLUMNS, RECORDED],
    ...rows.map(({ metric, value }) => [
      metric.name,
      metric.currency ?? metric.unit,
      value.periodStart,
      value.periodEnd,
      value.kind,
      value.amount ?? "unknown",
      value.source,
      value.recordedAt,
    ]),
  ];
  // The mark at the start tells a spreadsheet that the text is UTF-8.
  return `\ufeff${lines.map((line) => `${line.map(cell).join(",")}\r\n`).join("")}`;
}

/** The records of a CSV text with the line each starts on, or null. */
export function readCsv(text: string) {
  const records: { line: number; cells: string[] }[] = [];
  // A cell, quoted or not, and what ends it.
  const pattern = /(?:"([^"]*(?:""[^"]*)*)"|([^",\r\n]*))(,|\r\n|\n|\r|$)/y;
  let line = 1;
  let current = { line, cells: [] as string[] };
  while (pattern.lastIndex < text.length || current.cells.length > 0) {
    const match = pattern.exec(text);
    if (!match) return null;
    const [whole, quoted, bare, end] = match;
    current.cells.push(quoted?.replaceAll('""', '"') ?? bare!);
    line += whole.match(/\r\n|\n|\r/g)?.length ?? 0;
    if (end === ",") continue;
    // An empty line is not a record.
    if (current.cells.some((value) => value !== "")) records.push(current);
    current = { line, cells: [] };
    if (end === "") break;
  }
  return records;
}

export type ImportFileProblem =
  "file_too_large" | "not_csv" | "wrong_columns" | "no_rows" | "too_many_rows";
export type ImportRowProblem =
  | "wrong_cell_count"
  | "unknown_metric"
  | "wrong_unit"
  | "invalid_period"
  | "invalid_kind"
  | "invalid_amount"
  | "invalid_source"
  | "repeated_row"
  | "other_value_recorded";

export type ImportRow = {
  line: number;
  metric: string;
  unit: string;
  period: string;
  kind: string;
  amount: string;
} & (
  | {
      status: "add";
      value: {
        metricId: string;
        periodStart: string;
        periodEnd: string;
        kind: MetricKind;
        amount: string | null;
        source: string;
      };
    }
  /** Recorded already, as the current value or an earlier one. */
  | { status: "known" }
  | { status: "refused"; reason: ImportRowProblem }
);

/**
 * What a file would do, given what is recorded. The hash names exactly this
 * result, so an import adds what the owner saw or nothing.
 */
export function planImport(
  text: string,
  metrics: CsvMetric[],
  recorded: (StoredValue & { metricId: string })[],
) {
  const problem = (reason: ImportFileProblem) => ({
    status: "rejected" as const,
    reason,
  });
  if (Buffer.byteLength(text) > MAX_IMPORT_BYTES) {
    return problem("file_too_large");
  }
  const records = readCsv(text.replace(/^\ufeff/, ""));
  if (!records) return problem("not_csv");
  const header = (records.shift()?.cells ?? []).map((name) =>
    name.trim().toLowerCase(),
  );
  const known = new Set<string>([...COLUMNS, RECORDED]);
  if (
    !COLUMNS.every((name) => header.includes(name)) ||
    new Set(header).size !== header.length ||
    !header.every((name) => known.has(name))
  ) {
    return problem("wrong_columns");
  }
  if (records.length === 0) return problem("no_rows");
  if (records.length > MAX_IMPORT_ROWS) return problem("too_many_rows");

  const key = (value: {
    metricId: string;
    periodStart: string;
    periodEnd: string;
    kind: string;
  }) =>
    [value.metricId, value.periodStart, value.periodEnd, value.kind].join("/");
  const stored = new Map<string, StoredValue[]>();
  for (const value of recorded) {
    const versions = stored.get(key(value));
    if (versions) versions.push(value);
    else stored.set(key(value), [value]);
  }
  const seen = new Set<string>();

  const rows = records.map(({ line, cells }): ImportRow => {
    const at = (name: (typeof COLUMNS)[number]) =>
      plain((cells[header.indexOf(name)] ?? "").trim());
    const shown = {
      line,
      metric: at("metric"),
      unit: at("unit"),
      period: `${at("period_start")} to ${at("period_end")}`,
      kind: at("kind"),
      amount: at("amount"),
    };
    const refused = (reason: ImportRowProblem) => ({
      ...shown,
      status: "refused" as const,
      reason,
    });
    if (cells.length !== header.length) return refused("wrong_cell_count");
    const metric = metrics.find((m) => m.name === shown.metric);
    if (!metric) return refused("unknown_metric");
    if (at("unit") !== (metric.currency ?? metric.unit)) {
      return refused("wrong_unit");
    }
    const unknown = shown.amount.toLowerCase() === "unknown";
    const amount = unknown ? null : parseAmount(shown.amount, metric.currency);
    if (!unknown && amount === null) return refused("invalid_amount");
    const parsed = valueSchema.safeParse({
      metricId: metric.id,
      periodStart: at("period_start"),
      periodEnd: at("period_end"),
      kind: shown.kind,
      amount,
      source: at("source"),
    });
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      return refused(
        field === "kind"
          ? "invalid_kind"
          : field === "source"
            ? "invalid_source"
            : "invalid_period",
      );
    }
    const value = parsed.data;
    if (seen.has(key(value))) return refused("repeated_row");
    seen.add(key(value));
    const versions = stored.get(key(value));
    if (!versions) return { ...shown, status: "add", value };
    return versions.some(
      (v) => v.amount === value.amount && v.source === value.source,
    )
      ? { ...shown, status: "known" }
      : refused("other_value_recorded");
  });
  return { status: "ok" as const, rows, plan: textHash(JSON.stringify(rows)) };
}
