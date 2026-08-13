import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./layout.tsx", import.meta.url), "utf8");

describe("project layout workflow mounting", () => {
  it("mounts workflow guidance without replacing scenario entry routing", () => {
    expect(source).toContain("<ContinueBanner");
    expect(source).toContain("<WorkflowTodoPanel");
    expect(source).toContain("<CommandPalette");
    expect(source).toContain("scenario.entryStageId");
  });

  it("supports both command-key variants and visible sidebar triggers", () => {
    expect(source).toContain("event.metaKey || event.ctrlKey");
    expect(source).toContain("setPaletteOpen(true)");
    expect(source).toContain("setTodoOpen((open) => !open)");
  });
});
