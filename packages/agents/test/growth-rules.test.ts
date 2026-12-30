import { describe, expect, it } from "vitest";
import {
  countLeads,
  LEAD_STAGES,
  LEAD_TARGETS,
  normalizeDomain,
  normalizeEmail,
  normalizeProfile,
  recipientOf,
  sameName,
} from "../src/growth-rules.js";

describe("identifiers", () => {
  it.each([
    ["example.com", "example.com"],
    ["HTTPS://www.Example.com/about?x=1#top", "example.com"],
    ["example.com.", "example.com"],
    ["bücher.example", "xn--bcher-kva.example"],
    ["shop.example.co.uk", "shop.example.co.uk"],
    ["www.example", "www.example"],
    ["www.www.example.com", "example.com"],
    ["localhost", null],
    ["127.0.0.1", null],
    ["https://[::1]/", null],
    ["user@example.com", null],
    ["example.com:8080", null],
    ["mailto:a@example.com", null],
    ["javascript:alert(1)", null],
    ["two words.example", null],
    ["", null],
  ])("reads the domain %j as %j", (typed, expected) => {
    expect(normalizeDomain(typed)).toBe(expected);
    if (expected) expect(normalizeDomain(expected)).toBe(expected);
  });

  it.each([
    [
      "https://www.social.example/in/Ada-L/?utm_source=x",
      "social.example/in/Ada-L",
    ],
    ["social.example/in/ada-l", "social.example/in/ada-l"],
    ["social.example/page.php?id=12&ref=x", "social.example/page.php?id=12"],
    ["social.example/find?user=B&hl=en&a=1", "social.example/find?a=1&user=B"],
    ["https://social.example/", null],
    ["not a link", null],
  ])("reads the profile %j as %j", (typed, expected) => {
    expect(normalizeProfile(typed)).toBe(expected);
    // A saved address is read again on every edit.
    if (expected) expect(normalizeProfile(expected)).toBe(expected);
  });

  it.each([
    ["Ada@Example.COM", "ada@example.com"],
    ["ada+x@bücher.example", "ada+x@xn--bcher-kva.example"],
    ["Ada <ada@example.com>", null],
    ["ada@example.com/path", null],
    ["ada@localhost", null],
    ["ada@@example.com", null],
    ["ada", null],
  ])("reads the email %j as %j", (typed, expected) => {
    expect(normalizeEmail(typed)).toBe(expected);
  });
});

it.each([
  ["Ada Example", "ada  EXAMPLE", true],
  ["Example, Ada", "Ada Example", true],
  ["Zoë Müller", "Zoe\u0308 Mu\u0308ller", true],
  ["Zoë Müller", "Zoe Muller", true],
  ["Мария Иванова", "мария иванова", true],
  ["Ada O’Brien", "Ada OBrien", true],
  ["Ada O´Brien", "Ada OBrien", true],
  ["Jean-Luc Example", "Jean Luc Example", true],
  ["Ada Example", "Ada B. Example", false],
  ["Ada Example", "Bo Example", false],
])("reads %j and %j as one name: %j", (one, other, same) => {
  expect(sameName(one, other)).toBe(same);
});

it("moves one step forward, back from a draft, to closed and out of it", () => {
  const allowed = LEAD_STAGES.flatMap((from) =>
    LEAD_TARGETS[from].map((to) => `${from} ${to}`),
  );
  expect(allowed).toEqual([
    "new qualified",
    "new closed",
    "qualified draft_ready",
    "qualified replied",
    "qualified closed",
    "draft_ready contacted",
    "draft_ready qualified",
    "draft_ready closed",
    "contacted replied",
    "contacted closed",
    "replied converted",
    "replied closed",
    "converted closed",
    "closed qualified",
  ]);
});

it("takes the recipient from the records", () => {
  const company = { domain: "example.com", profile: "social.example/co" };
  const contact = { email: null, profile: "social.example/ada" };
  expect(recipientOf("web_form", company, contact)).toBe("example.com");
  expect(recipientOf("profile", company, null)).toBe("social.example/co");
  expect(recipientOf("profile", company, contact)).toBe("social.example/ada");
  expect(recipientOf("email", company, contact)).toBeNull();
  expect(recipientOf("email", company, null)).toBeNull();
});

describe("counts", () => {
  const on = (
    type: Parameters<typeof countLeads>[0][number][number]["type"],
    occurredOn: string,
  ) => ({ type, occurredOn });

  it("counts each contacted lead once, and what followed the first message", () => {
    expect(
      countLeads([
        [
          on("reply", "2026-01-05"),
          on("positive_reply", "2026-01-06"),
          on("sent", "2026-01-02"),
          on("sent", "2026-01-04"),
        ],
        [on("sent", "2026-01-03"), on("opt_out", "2026-01-03")],
        // Before the first message, so not an answer to it.
        [on("reply", "2026-01-01"), on("sent", "2026-01-08")],
        // Never contacted, so in no part of the contacted leads.
        [on("meeting", "2026-02-01"), on("conversion", "2026-02-02")],
        [],
      ]),
    ).toEqual({
      leads: 5,
      contacted: 3,
      replied: 1,
      positive: 1,
      meetings: 0,
      converted: 0,
      optedOut: 1,
      inbound: 0,
      inboundConverted: 0,
      from: "2026-01-02",
      to: "2026-01-08",
    });
  });

  it("counts a lead who wrote first apart from the contacted ones", () => {
    expect(
      countLeads([
        [on("inquiry", "2026-01-02"), on("conversion", "2026-01-09")],
        // The owner's later answer does not make it a contacted lead.
        [on("inquiry", "2026-01-03"), on("sent", "2026-01-03")],
        [on("sent", "2026-01-01"), on("inquiry", "2026-01-05")],
      ]),
    ).toMatchObject({
      leads: 3,
      contacted: 1,
      converted: 0,
      inbound: 2,
      inboundConverted: 1,
      from: "2026-01-01",
      to: "2026-01-09",
    });
  });

  it("has no days without a contacted lead", () => {
    expect(countLeads([[]])).toMatchObject({
      leads: 1,
      contacted: 0,
      from: null,
      to: null,
    });
  });
});
