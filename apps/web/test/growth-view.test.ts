import { describe, expect, it } from "vitest";
import {
  approvalStopped,
  markOn,
  recordAddress,
  shareText,
  type Company,
  type Contact,
  type GrowthLead,
} from "../src/growth/client";

const holder = (marked: boolean) =>
  ({ doNotContact: { marked, seq: 0, history: [] } }) as unknown as Company &
    Contact;
const lead = (fields: Partial<GrowthLead> = {}) =>
  ({
    stage: "qualified",
    company: holder(false),
    contact: holder(false),
    ...fields,
  }) as GrowthLead;
const draft = (recipient: string | null, approvedFor?: string) => ({
  recipient,
  versions: [
    { approval: approvedFor ? { recipient: approvedFor } : null },
  ] as GrowthLead["drafts"][number]["versions"],
});

it("shows a share with its total, and never 0% of nothing", () => {
  expect(shareText(1, 3)).toBe("1 of 3 (33%)");
  expect(shareText(0, 4)).toBe("0 of 4 (0%)");
  expect(shareText(0, 0)).toBe("N/A");
});

it("links to a record with and without a project", () => {
  expect(recordAddress("", "x")).toBe("/growth?tab=companies#record-x");
  expect(recordAddress("?project=p", "x")).toBe(
    "/growth?project=p&tab=companies#record-x",
  );
});

describe("what stops an approval", () => {
  it("names the mark of the contact, or of the company that covers it", () => {
    expect(markOn(holder(false), null)).toBeNull();
    expect(markOn(holder(true), holder(true))).toBe("contact");
    expect(markOn(holder(true), holder(false))).toBe("company");
    expect(
      approvalStopped(lead({ company: holder(true) }), draft("a@example.com")),
    ).toContain("covers its contacts");
  });

  it("names a finished lead, a missing address and another recipient", () => {
    expect(
      approvalStopped(lead({ stage: "closed" }), draft("a@example.com")),
    ).toBe("The lead is closed.");
    expect(approvalStopped(lead(), draft(null))).toContain("No address");
    expect(
      approvalStopped(lead(), draft("b@example.com", "a@example.com")),
    ).toContain("approved for a@example.com");
    expect(approvalStopped(lead(), draft("a@example.com"))).toBe("");
  });
});
