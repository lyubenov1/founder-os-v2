import { describe, expect, it } from "vitest";
import { commandsFor, opensPalette } from "../app/command-palette";
import { workspacePages } from "../app/workspace-pages";

const project = "?project=1c4a7b63-8a5f-4d1f-8b1e-2d3c4b5e6f70";

describe("palette commands", () => {
  it("offers every page of the side bar and keeps the project", () => {
    const commands = commandsFor("", project, "chat");
    expect(commands.map(({ label }) => label)).toEqual([
      ...workspacePages.map(({ label }) => label),
      "New chat",
      "Capture a signal",
    ]);
    expect(commands.find(({ id }) => id === "runs")?.href).toBe(
      `/runs${project}`,
    );
    expect(commands.find(({ id }) => id === "settings")?.href).toBe(
      "/settings",
    );
  });

  it("filters by every typed word and ends with the search", () => {
    expect(commandsFor(" KNOW rev ", project, "chat")).toEqual([
      { id: "memory", label: "Knowledge review", href: `/memory${project}` },
      {
        id: "search-words",
        label: "Search for “KNOW rev”",
        href: `/search${project}&q=KNOW+rev`,
      },
    ]);
    expect(commandsFor("a&b=c", "", "chat")).toEqual([
      {
        id: "search-words",
        label: "Search for “a&b=c”",
        href: "/search?q=a%26b%3Dc",
      },
    ]);
  });
});

describe("palette shortcut", () => {
  const press = {
    key: "k",
    code: "KeyK",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
  };
  const command = { ...press, metaKey: true };
  const control = { ...press, ctrlKey: true };

  it("is Cmd+K on a Mac and Ctrl+K elsewhere", () => {
    expect(opensPalette(command, true)).toBe(true);
    // Deletes to the end of the line in a Mac text field.
    expect(opensPalette(control, true)).toBe(false);
    expect(opensPalette(control, false)).toBe(true);
    expect(opensPalette(command, false)).toBe(false);
  });

  it("works on a layout without Latin letters, not on another Latin one", () => {
    expect(opensPalette({ ...command, key: "к" }, true)).toBe(true);
    expect(opensPalette({ ...command, key: "t" }, true)).toBe(false);
  });

  it("leaves composing, repeats and other combinations alone", () => {
    for (const change of [
      { isComposing: true },
      { repeat: true },
      { shiftKey: true },
      { altKey: true },
      { defaultPrevented: true },
    ])
      expect(opensPalette({ ...command, ...change }, true)).toBe(false);
  });
});
