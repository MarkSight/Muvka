import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("workflow anchor wiring", () => {
  it("writes stable anchors from novel, script, and production objects", () => {
    const novel = read("./novel/page.tsx");
    const script = read("./script/page.tsx");
    const production = read("./production/page.tsx");
    for (const source of [novel, script, production]) {
      expect(source).toContain("useWorkflowAnchor");
      expect(source).toContain("setAnchor");
    }
    expect(novel).toContain('objectKind: "chapter"');
    expect(script).toContain('objectKind: "script_episode"');
    expect(production).toContain('objectKind: "storyboard"');
  });

  it("keeps the production mode and batched actions as preference/UI boundaries", () => {
    const production = read("./production/page.tsx");
    expect(production).toContain("<TrackModeSelector");
    expect(production).toContain("useBatchedExpand");
    expect(production).toContain("workflow/todo");
  });
});
