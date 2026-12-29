import { describe, expect, it } from "vitest";
import { amountText, taskOrder, type Task } from "../src/ventures/client";

describe("amounts", () => {
  it("shows every digit with the currency or unit, and unknown as unknown", () => {
    const money = { currency: "EUR", unit: "" };
    const digits = amountText("999999999999999.99", money);
    expect(digits.replace(/[^\dA-Z]/g, "")).toBe("99999999999999999EUR");
    expect(amountText("5", money)).toMatch(/^5[.,]00 EUR$/);
    expect(amountText("0", { currency: null, unit: "%" })).toBe("0 %");
    expect(amountText(null, money)).toBe("Unknown");
  });
});

describe("task order", () => {
  it("puts unfinished tasks first, by date and then by priority", () => {
    const task = (title: string, fields: Partial<Task> = {}) =>
      ({
        title,
        status: "open",
        priority: "normal",
        dueOn: null,
        ...fields,
      }) as Task;
    const sorted = [
      task("done", { status: "done", dueOn: "2026-01-01" }),
      task("no date"),
      task("high", { priority: "high" }),
      task("later", { dueOn: "2026-02-01" }),
      task("soon", { dueOn: "2026-01-02" }),
    ].sort(taskOrder);
    expect(sorted.map((item) => item.title)).toEqual([
      "soon",
      "later",
      "high",
      "no date",
      "done",
    ]);
  });
});
