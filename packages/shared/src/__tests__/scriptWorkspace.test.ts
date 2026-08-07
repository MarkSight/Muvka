import { describe, expect, it } from "vitest";
import { ScriptWorkspaceKind } from "../enums.js";
import { ScriptWorkspaceSchema } from "../script.js";

describe("script workspace kinds", () => {
  it("keeps the existing order and accepts the promo clip plan workspace", () => {
    expect(ScriptWorkspaceKind.options).toEqual(["skeleton", "strategy", "clip_plan"]);
    expect(ScriptWorkspaceKind.parse("skeleton")).toBe("skeleton");
    expect(ScriptWorkspaceKind.parse("strategy")).toBe("strategy");
    expect(ScriptWorkspaceKind.parse("clip_plan")).toBe("clip_plan");
    expect(() => ScriptWorkspaceKind.parse("unknown")).toThrow();
  });

  it("uses the expanded kind in the shared workspace schema", () => {
    expect(
      ScriptWorkspaceSchema.parse({
        id: "workspace-1",
        projectId: "project-1",
        kind: "clip_plan",
        updatedAt: 1,
      }),
    ).toMatchObject({ kind: "clip_plan", content: "", structured: {}, version: 0 });
  });
});
