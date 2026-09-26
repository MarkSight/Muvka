/**
 * 剧本工作区（`ScriptWorkspace`）与 `creative_plan_v1` 的共存守护。
 *
 * 守护的契约：`ScriptWorkspaceKind` 保持既有顺序 `skeleton → strategy → clip_plan`，
 * 未知 kind 抛错；旧 workspace 文档（任意 `structured` 载荷、`version: 7`）继续解析；
 * 两种 schema 互不吸收——严格 plan schema 拒收 workspace 文档，旧 workspace schema 对
 * plan 多余字段不报错。
 * fixture 的 id 与时间戳 `1757100000000` 是固定字面量。
 */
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
    // workspace 文档不是 plan：严格的 plan schema 会拒绝它……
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
    // ……反过来，plan 也不是 workspace：旧 workspace schema 不认识这些字段，只忽略它们。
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
