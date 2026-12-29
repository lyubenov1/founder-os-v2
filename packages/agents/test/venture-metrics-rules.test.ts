import { describe, expect, it } from "vitest";
import {
  MAX_IMPORT_ROWS,
  planImport,
  readCsv,
  writeCsv,
} from "../src/venture-csv.js";
import {
  parseAmount,
  subtract,
  toPeriods,
  type StoredValue,
} from "../src/venture-metrics-rules.js";

const metric = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Revenue",
  currency: "EUR",
  unit: "",
};
const share = {
  id: "00000000-0000-4000-8000-000000000002",
  name: "=Share",
  currency: null,
  unit: "%",
};
const metrics = [metric, share];
const stored = (value: Partial<StoredValue> = {}): StoredValue => ({
  periodStart: "2026-01-01",
  periodEnd: "2026-01-31",
  kind: "actual",
  version: 1,
  amount: "100",
  source: "Bank",
  recordedAt: "2026-02-01T00:00:00.000Z",
  ...value,
});

describe("amounts", () => {
  it("keeps plain decimals exactly and refuses everything else", () => {
    for (const [sent, kept] of [
      ["1200.50", "1200.5"],
      ["007", "7"],
      ["-0.00", "0"],
      ["-3.10", "-3.1"],
      ["999999999999999.99", "999999999999999.99"],
    ] as const) {
      expect(parseAmount(sent, "EUR")).toBe(kept);
    }
    for (const sent of ["", "1,5", "1e3", "NaN", "1.234", "+1", " 1", ".5"]) {
      expect(parseAmount(sent, "EUR"), sent).toBeNull();
    }
    expect(parseAmount("1.5", "JPY")).toBeNull();
    expect(parseAmount("1234.50", "PKR")).toBe("1234.5");
    expect(parseAmount("1.234", "KWD")).toBe("1.234");
    expect(parseAmount("1.234567", null)).toBe("1.234567");
    expect(parseAmount("1.2345678", null)).toBeNull();
  });

  it("subtracts without rounding", () => {
    expect(subtract("0.3", "0.1")).toBe("0.2");
    expect(subtract("0.1", "0.3")).toBe("-0.2");
    expect(subtract("999999999999999.99", "-0.01")).toBe("1000000000000000");
    expect(subtract("5", "5.000001")).toBe("-0.000001");
    expect(subtract("-2", "-2")).toBe("0");
  });

  it("shows a difference only when both are known for the same period", () => {
    const difference = (values: Partial<StoredValue>[]) =>
      toPeriods(values.map(stored)).map((period) => period.difference);
    const forecast = { kind: "forecast", amount: "80" } as const;
    expect(difference([{}])).toEqual([null]);
    expect(difference([{}, forecast])).toEqual(["20"]);
    expect(difference([{ amount: null }, forecast])).toEqual([null]);
    expect(difference([{}, { ...forecast, periodEnd: "2026-01-30" }])).toEqual([
      null,
      null,
    ]);
    // The correction counts, and the earlier value stays.
    const [period] = toPeriods(
      [{}, { version: 2, amount: "90" }, forecast].map(stored),
    );
    expect(period!.difference).toBe("10");
    expect(period!.actual.map((value) => value.amount)).toEqual(["90", "100"]);
  });
});

const HEADER = "metric,unit,period_start,period_end,kind,amount,source";
const plan = (
  rows: string[],
  recorded: (StoredValue & { metricId: string })[] = [],
) => {
  const result = planImport([HEADER, ...rows].join("\n"), metrics, recorded);
  if (result.status !== "ok") throw new Error(result.reason);
  return result;
};
const good = "Revenue,EUR,2026-01-01,2026-01-31,actual,100,Bank";

describe("CSV", () => {
  it("reads quotes, line breaks in cells and every line ending", () => {
    expect(readCsv('a,"b ""c"", d"\r\n\r\n"two\nlines",\nlast')).toEqual([
      { line: 1, cells: ["a", 'b "c", d'] },
      { line: 3, cells: ["two\nlines", ""] },
      { line: 5, cells: ["last"] },
    ]);
    expect(readCsv('a,"open')).toBeNull();
    expect(readCsv('"a"b,c')).toBeNull();
    expect(readCsv(`"${'x""'.repeat(60_000)}"`)).toHaveLength(1);
  });

  it("writes no cell that runs as a formula, and reads its own file back", () => {
    const sources = [
      '=HYPERLINK("http://x")',
      "+1",
      "-1+1",
      "@SUM(A1)",
      "＝1",
      "'=kept",
      "'plain",
      "a, b",
      "x;=A1+5;'=y;-5",
      "x\n=A1\n'z",
      'x;"=A1;""\'=y',
      "-5",
    ];
    const rows = sources.map((source, index) => ({
      metric: share,
      value: stored({
        periodStart: `2026-01-${String(index + 1).padStart(2, "0")}`,
        amount: index === 0 ? null : "-5.5",
        source,
      }),
    }));
    const csv = writeCsv(rows);
    for (const { cells } of readCsv(csv.slice(1))!) {
      for (const cell of cells) {
        if (cell === "-5" || cell === "-5.5") continue;
        // Also when a spreadsheet ends cells at semicolons or lines.
        for (const part of cell.split(/[;\n]/)) {
          expect(part).not.toMatch(/^"*[=+\-@＝]/);
        }
      }
    }
    const recorded = rows.map(({ metric: { id }, value }) => ({
      ...value,
      metricId: id,
    }));
    const added = planImport(csv, metrics, []);
    if (added.status !== "ok") throw new Error(added.reason);
    expect(
      added.rows.map((row) => row.status === "add" && row.value.source),
    ).toEqual(sources);
    expect(added.rows[0]).toMatchObject({ value: { amount: null } });
    const again = planImport(csv, metrics, recorded);
    if (again.status !== "ok") throw new Error(again.reason);
    expect(again.rows.map((row) => row.status)).toEqual(
      sources.map(() => "known"),
    );
  });

  it("gives each refused row its line and reason", () => {
    const { rows } = plan([
      good,
      good,
      "Revenue,EUR",
      "Profit,EUR,2026-01-01,2026-01-31,actual,100,Bank",
      "Revenue,USD,2026-02-01,2026-02-28,actual,100,Bank",
      "Revenue,EUR,2026-02-30,2026-02-28,actual,100,Bank",
      "Revenue,EUR,2026-02-02,2026-02-01,actual,100,Bank",
      "Revenue,EUR,2026-02-01,2026-02-28,guess,100,Bank",
      'Revenue,EUR,2026-02-01,2026-02-28,actual,"1,000",Bank',
      "Revenue,EUR,2026-02-01,2026-02-28,actual,,Bank",
      "Revenue,EUR,2026-02-01,2026-02-28,actual,100,",
    ]);
    expect(
      rows.map((row) => [
        row.line,
        row.status === "refused" ? row.reason : row.status,
      ]),
    ).toEqual([
      [2, "add"],
      [3, "repeated_row"],
      [4, "wrong_cell_count"],
      [5, "unknown_metric"],
      [6, "wrong_unit"],
      [7, "invalid_period"],
      [8, "invalid_period"],
      [9, "invalid_kind"],
      [10, "invalid_amount"],
      [11, "invalid_amount"],
      [12, "invalid_source"],
    ]);
  });

  it("adds nothing for a value recorded now or before a correction", () => {
    const first = { ...stored(), metricId: metric.id };
    const corrected = { ...first, version: 2, amount: "90" };
    const status = (recorded: (typeof first)[]) =>
      plan([good], recorded).rows[0]!;
    expect(status([first]).status).toBe("known");
    expect(status([first, corrected]).status).toBe("known");
    expect(status([{ ...first, amount: "90" }])).toMatchObject({
      status: "refused",
      reason: "other_value_recorded",
    });
  });

  it("refuses a file it cannot use as a whole", () => {
    const reason = (text: string) => planImport(text, metrics, []);
    const refused = (reason: string) => ({ status: "rejected", reason });
    expect(reason("x".repeat(256 * 1024 + 1))).toEqual(
      refused("file_too_large"),
    );
    expect(reason('"open')).toEqual(refused("not_csv"));
    expect(reason("")).toEqual(refused("wrong_columns"));
    expect(reason(`${HEADER},extra\n${good},x`)).toEqual(
      refused("wrong_columns"),
    );
    expect(reason(HEADER)).toEqual(refused("no_rows"));
    expect(
      reason(`${HEADER}\n${`${good}\n`.repeat(MAX_IMPORT_ROWS + 1)}`),
    ).toEqual(refused("too_many_rows"));
  });
});
