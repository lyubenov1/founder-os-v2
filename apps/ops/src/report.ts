export type CheckStatus = "ok" | "warn" | "fail" | "info";

/**
 * One doctor finding. `detail` and `action` are written for the terminal and
 * must never carry secret values, raw driver errors or connection strings with
 * credentials.
 */
export type Check = {
  readonly group: string;
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
  readonly action?: string;
};

const tags: Record<CheckStatus, string> = {
  ok: "  ok",
  warn: "warn",
  fail: "FAIL",
  info: "info",
};

export function summarize(checks: readonly Check[]) {
  const count = (status: CheckStatus) =>
    checks.filter((check) => check.status === status).length;
  return { ok: count("ok"), warn: count("warn"), fail: count("fail") };
}

export function formatReport(checks: readonly Check[]) {
  const lines: string[] = [];
  const width = Math.max(...checks.map((check) => check.name.length));
  // Checks of one group can come from different steps; print each group once.
  for (const group of new Set(checks.map((check) => check.group))) {
    lines.push("", group);
    for (const check of checks.filter((entry) => entry.group === group)) {
      lines.push(
        `  [${tags[check.status]}] ${check.name.padEnd(width)}  ${check.detail}`,
      );
      if (check.action) {
        lines.push(`  ${" ".repeat(7 + width)}  → ${check.action}`);
      }
    }
  }
  const { ok, warn, fail } = summarize(checks);
  lines.push(
    "",
    `${ok} ok, ${warn} ${warn === 1 ? "warning" : "warnings"}, ${fail} ${fail === 1 ? "failure" : "failures"}.`,
  );
  return lines.join("\n");
}
