/**
 * 用源码文本断言守护场景编辑器的保存路径：新建、编辑、发布切换三条路径都必须继续带上
 * `objectGraph`、`stageGraph`、`capabilityBindings`、`reviewGates` 四个字段，
 * 并在保存前调用对象图、阶段图、能力绑定、审核门的引用完整性校验 helper。
 *
 * 为什么用源码断言而不是运行时断言：这两条都是组件内部的接线——字段有没有进 payload、
 * 校验函数有没有被调起。运行时验证要驱动整个表单（i18n、查询、mutation 全要 mock）才能间接看到，
 * 失败信息也不如直接指出「某个字段从 payload 里消失了」清楚。契约来源见
 * docs/designs/2026-07-07-工作流对象化改造设计.md（保存边界校验、「校验错误必须在保存前可见」）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** `apps/web` 根目录：本文件在 `src/components/settings/` 下，向上三层。 */
const root = join(__dirname, "..", "..", "..");
/** 读 `apps/web` 下的源码文本，断言保存路径上的字段与校验调用。 */
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("ScenariosSection object workflow editor", () => {
  it("keeps object workflow fields when creating, editing, and toggling publish", () => {
    const source = read("src/components/settings/ScenariosSection.tsx");

    expect(source).toContain("objectGraph: { objects: [], relations: [] }");
    expect(source).toContain("stageGraph: { nodes: [], edges: [] }");
    expect(source).toContain("capabilityBindings: []");
    expect(source).toContain("reviewGates: []");
    expect(source).toContain("objectGraph: scenario.objectGraph");
    expect(source).toContain("stageGraph: scenario.stageGraph");
    expect(source).toContain("capabilityBindings: scenario.capabilityBindings");
    expect(source).toContain("reviewGates: scenario.reviewGates");
    expect(source).toContain("const { builtin, overridden, available, entryStage, id, ...config }");
  });

  it("validates object, node, binding, and review gate references before save", () => {
    const source = read("src/components/settings/ScenariosSection.tsx");

    expect(source).toContain("parseWorkflowText");
    expect(source).toContain("validateWorkflowDraft");
    expect(source).toContain("findUnknownObjectIds");
    expect(source).toContain("findBrokenObjectRelations");
    expect(source).toContain("findBrokenStageObjectReferences");
    expect(source).toContain("findBrokenStageEdges");
    expect(source).toContain("findBrokenCapabilityBindings");
    expect(source).toContain("findBrokenReviewGateReferences");
    expect(source).toContain("findBrokenNodeReviewGateReferences");
  });
});
