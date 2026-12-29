/* Pure rules for metric values: exact decimals, periods and differences. */

const DECIMALS = 6;
const AMOUNT = /^(-?)0*(\d{1,15})(?:\.(\d{1,6}))?$/;

/**
 * Decimals of the currencies that do not have two, from ISO 4217. The runtime's
 * own list follows everyday use instead and leaves out decimals still in books.
 */
const CURRENCY_DECIMALS: [number, string][] = [
  [0, "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF"],
  [3, "BHD IQD JOD KWD LYD OMR TND"],
  [4, "CLF UYW"],
];
const currencyDecimals = (currency: string) =>
  CURRENCY_DECIMALS.find(([, codes]) => codes.includes(currency))?.[0] ?? 2;

/**
 * An amount in its one written form, without needless zeros, or null when it
 * is not a plain decimal. Money has no more decimals than its currency, so
 * "1.234" euros is refused instead of guessed.
 */
export function parseAmount(value: string, currency: string | null) {
  const match = AMOUNT.exec(value);
  if (!match) return null;
  const [, sign, whole, decimals = ""] = match;
  if (currency !== null && decimals.length > currencyDecimals(currency)) {
    return null;
  }
  const fraction = decimals.replace(/0+$/, "");
  const amount = fraction ? `${whole}.${fraction}` : whole!;
  return amount === "0" ? amount : sign + amount;
}

/** Integer number of the smallest decimal, so nothing is rounded. */
function units(amount: string) {
  const [whole, fraction = ""] = amount.replace("-", "").split(".");
  const value = BigInt(whole! + fraction.padEnd(DECIMALS, "0"));
  return amount.startsWith("-") ? -value : value;
}

/** `a - b`, exactly. */
export function subtract(a: string, b: string) {
  const value = units(a) - units(b);
  const digits = String(value < 0n ? -value : value).padStart(
    DECIMALS + 1,
    "0",
  );
  const fraction = digits.slice(-DECIMALS).replace(/0+$/, "");
  return `${value < 0n ? "-" : ""}${digits.slice(0, -DECIMALS)}${fraction && `.${fraction}`}`;
}

export type MetricKind = "actual" | "forecast";
export type MetricValue = {
  version: number;
  /** Null is unknown. */
  amount: string | null;
  source: string;
  recordedAt: string;
};
export type StoredValue = MetricValue & {
  periodStart: string;
  periodEnd: string;
  kind: MetricKind;
};
export type MetricPeriod = {
  start: string;
  end: string;
  /** Every version, the current one first; empty when nothing is recorded. */
  actual: MetricValue[];
  forecast: MetricValue[];
  /** Actual minus forecast, or null unless both are known. */
  difference: string | null;
};

/** The values by period, the latest period first. */
export function toPeriods(values: StoredValue[]): MetricPeriod[] {
  const periods = new Map<string, MetricPeriod>();
  for (const value of values) {
    const { periodStart, periodEnd, kind } = value;
    const { version, amount, source, recordedAt } = value;
    const key = `${periodStart}/${periodEnd}`;
    const period = periods.get(key) ?? {
      start: periodStart,
      end: periodEnd,
      actual: [],
      forecast: [],
      difference: null,
    };
    period[kind].push({ version, amount, source, recordedAt });
    periods.set(key, period);
  }
  for (const period of periods.values()) {
    for (const kind of ["actual", "forecast"] as const) {
      period[kind].sort((a, b) => b.version - a.version);
    }
    const [actual, forecast] = [period.actual[0], period.forecast[0]];
    if (actual?.amount != null && forecast?.amount != null) {
      period.difference = subtract(actual.amount, forecast.amount);
    }
  }
  return [...periods.values()].sort(
    (a, b) => b.start.localeCompare(a.start) || b.end.localeCompare(a.end),
  );
}
