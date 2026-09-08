import { describe, expect, it } from "vitest";
import { validateCreativePlan } from "../creativePlan.js";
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

describe("script workspace vs creative_plan_v1 coexistence", () => {
  it("keeps parsing legacy workspace documents with arbitrary structured payloads", () => {
    const legacy = ScriptWorkspaceSchema.parse({
      id: "workspace-legacy",
      projectId: "project-1",
      kind: "skeleton",
      content: "# 故事骨架\n旧版自由文档",
      structured: { chapters: [1, 2, 3], anything: { goes: true } },
      version: 7,
      updatedAt: 1757100000000,
    });
    expect(legacy.version).toBe(7);
    expect(legacy.structured).toEqual({ chapters: [1, 2, 3], anything: { goes: true } });
  });

  it("does not let the strict creative plan reject or absorb legacy workspaces", () => {
    // A workspace document is not a plan: the strict plan schema refuses it…
    expect(
      validateCreativePlan({
        id: "workspace-1",
        projectId: "project-1",
        kind: "skeleton",
        content: "",
        structured: {},
        version: 0,
        updatedAt: 1,
      }).ok,
    ).toBe(false);
    // …and a plan is not a workspace: the legacy workspace stays unaware of it.
    expect(
      ScriptWorkspaceSchema.safeParse({
        id: "plan-1",
        projectId: "project-1",
        kind: "skeleton",
        format: "creative_plan_v1",
        schemaVersion: 1,
        revision: 0,
        updatedAt: 1,
      }).success,
    ).toBe(true);
  });
});
