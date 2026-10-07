import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  STAGE_CAPABILITIES,
  isKnownStageId,
  isStageVisibleTo,
  scenarioStagePlugins,
} from "./catalog";

const projectRoutes = join(__dirname, "..", "..", "app", "p", "[projectId]");
const REGISTERED_BEFORE_PAGE_PLUGINS = new Set(["promo_batch", "delivery"]);

describe("scenario stage route policy", () => {
  it("requires every stage id to match a real route directory", () => {
    const stages = [...STAGE_CAPABILITIES, ...scenarioStagePlugins].filter(
      (stage) => !REGISTERED_BEFORE_PAGE_PLUGINS.has(stage.id),
    );
    const missing = stages.filter(
      (stage) => !existsSync(join(projectRoutes, stage.id, "page.tsx")),
    );
    expect(missing.map((stage) => stage.id)).toEqual([]);
  });

  it("registers the game promotion stage capabilities before their pages ship", () => {
    expect(isKnownStageId("promo_batch")).toBe(true);
    expect(isKnownStageId("delivery")).toBe(true);
    expect(scenarioStagePlugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "promo_batch",
          labelKey: "promoBatch",
          icon: "layers",
          defaultPanel: false,
          renderMode: "builtin",
          countKey: "tasks",
        }),
        expect.objectContaining({
          id: "delivery",
          labelKey: "delivery",
          icon: "package-check",
          defaultPanel: false,
          renderMode: "builtin",
        }),
      ]),
    );
  });
});

describe("admin-only stage visibility", () => {
  it("marks only the skills capability as admin-only", () => {
    // 「技能」是系统级能力目录管理页，普通用户不该在导航里看到入口；其余阶段对所有登录用户可见。
    expect(STAGE_CAPABILITIES.filter((stage) => stage.adminOnly).map((stage) => stage.id)).toEqual([
      "skills",
    ]);
  });

  it("hides admin-only stages from non-admin viewers and shows them to admins", () => {
    expect(isStageVisibleTo("skills", false)).toBe(false);
    expect(isStageVisibleTo("skills", true)).toBe(true);
  });

  it("keeps ordinary stages visible to everyone", () => {
    for (const id of ["agent", "novel", "script", "production", "canvas", "tasks", "assets"]) {
      expect(isStageVisibleTo(id, false)).toBe(true);
      expect(isStageVisibleTo(id, true)).toBe(true);
    }
  });

  it("treats unknown stage ids as visible", () => {
    // 目录缺项不该把正常入口藏掉：未知 id 一律可见。
    expect(isStageVisibleTo("not_a_registered_stage", false)).toBe(true);
  });
});
