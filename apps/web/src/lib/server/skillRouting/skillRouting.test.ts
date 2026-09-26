/**
 * 技能路由矩阵 resolver 的 golden 契约测试：内置行必须逐条复刻矩阵落地前的硬编码取值。
 *
 * 守护的契约：内置路由行的技能名与硬编码时代一致；阶梯按 slot 声明的层级走，命中行指向不存在的技能
 * 算错误、不下探到更一般的层级；同级同优先级是配置歧义（fail-closed）。
 * 技能清单从 `builtinLibraryDir()` 真实读取，不沿用开发机应用库里持久化的启用/禁用覆盖。
 * 来源：docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md。
 */
import { join } from "node:path";
import { type MarkArtLandDb, createDb, runMigrations, skillRoutes } from "@markartland/db";
import { FileSkillSource, builtinLibraryDir } from "@markartland/skills";
import { beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_SKILL_ROUTES } from "./builtin";
import { deleteSkillRoute, listSkillRouteSummaries, saveSkillRoute } from "./config";
import { SkillRouteError, resolveSkillRoute } from "./resolver";
import { SKILL_ROUTE_SLOT_DECLARATIONS } from "./slots";

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, join(process.cwd(), "..", "..", "packages", "db", "drizzle"));
  return db;
}

// 路由矩阵契约描述的是随仓库发布的清单，不能继承开发机应用库里持久化的启用/禁用覆盖。
const skills = new FileSkillSource([builtinLibraryDir()]);

describe("技能路由矩阵 resolver（决策管线四件套，20260706-技能路由矩阵）", () => {
  it("等价 golden：内置行必须复刻矩阵落地前的全部硬编码取值", () => {
    const db = makeDb();
    // style_pack：原 style-<artStyle> 名称派生（含下划线/连字符写法差异归一）。
    for (const [artStyle, expected] of [
      ["2d_flat_design", "style-2-d-flat-design"],
      ["2-d-flat-design", "style-2-d-flat-design"],
      ["realpeople_modern_city", "style-realpeople-modern-city"],
      ["3d_guofeng_cyber", "style-3-d-guofeng-cyber"],
    ] as const) {
      const resolved = resolveSkillRoute(db, { slot: "style_pack", context: { artStyle } }, skills);
      expect(resolved?.skillName, artStyle).toBe(expected);
    }
    // workflow_skill：原 creativeDocumentTasks 六个 target → 技能名映射。
    for (const [target, expected] of [
      ["skeleton", "story-skeleton"],
      ["strategy", "adaptation-strategy"],
      ["episode_script", "script-content"],
      ["shooting_plan", "director-plan"],
      ["storyboard_table", "storyboard-table"],
      ["derived_assets", "derive-assets"],
    ] as const) {
      const resolved = resolveSkillRoute(
        db,
        { slot: "workflow_skill", context: { targetKind: target } },
        skills,
      );
      expect(resolved?.skillName, target).toBe(expected);
    }
    // general_technique：原分镜硬编码。
    expect(
      resolveSkillRoute(
        db,
        { slot: "general_technique", context: { targetKind: "storyboard" } },
        skills,
      )?.skillName,
    ).toBe("storyboard-prompt-techniques");
    // genre_pack：原 flowGuard 字符串变换。
    expect(
      resolveSkillRoute(
        db,
        { slot: "genre_pack", context: { genre: "sweet_romance_novel" } },
        skills,
      )?.skillName,
    ).toBe("genre-sweet-romance-novel");
  });

  it("game_promo routes planning and script targets while preserving game_video", () => {
    const db = makeDb();
    for (const [targetKind, expected] of [
      ["skeleton", "promo-world-bible"],
      ["strategy", "promo-narrative-strategy"],
      ["episode_script", "promo-clip-script"],
    ] as const) {
      expect(
        resolveSkillRoute(
          db,
          { slot: "workflow_skill", context: { projectType: "game_promo", targetKind } },
          skills,
        )?.skillName,
        targetKind,
      ).toBe(expected);
    }

    expect(
      resolveSkillRoute(
        db,
        { slot: "workflow_skill", context: { projectType: "game_video", targetKind: "skeleton" } },
        skills,
      )?.skillName,
    ).toBe("game-video-blueprint");
  });

  it("显式访问顺序：更特殊层级（targetKind+artStyle）优先于一般层级（artStyle），且逐级记录 explain", () => {
    const db = makeDb();
    // 加一行分镜专属画风覆盖：分镜对象改用另一个真实存在的风格包。
    const saved = saveSkillRoute(db, {
      slot: "style_pack",
      targetKind: "storyboard",
      artStyle: "2d_flat_design",
      projectType: null,
      genre: null,
      modelRef: null,
      skillName: "style-2-d-90s-japanese-anime",
      sectionKey: null,
      priority: 0,
      enabled: true,
    });
    expect("row" in saved).toBe(true);

    const specific = resolveSkillRoute(
      db,
      { slot: "style_pack", context: { artStyle: "2d_flat_design", targetKind: "storyboard" } },
      skills,
    );
    expect(specific?.skillName).toBe("style-2-d-90s-japanese-anime");
    // explain：第一层（targetKind+artStyle+modelRef）因缺 modelRef 跳过，第二层命中。
    expect(specific?.explain.ladder[0]?.outcome).toBe("skipped");
    expect(specific?.explain.ladder[1]?.outcome).toBe("hit");
    expect(specific?.explain.chosen?.rowId).toBe(specific?.routeRowId);

    // 其他对象不受影响，回退到 artStyle 一般层级。
    const general = resolveSkillRoute(
      db,
      { slot: "style_pack", context: { artStyle: "2d_flat_design", targetKind: "asset" } },
      skills,
    );
    expect(general?.skillName).toBe("style-2-d-flat-design");
  });

  it("条件完全相同时按优先级优选；同优先级运行期兜底抛歧义", () => {
    const db = makeDb();
    // 同键（artStyle 层）加一行更高优先级的覆盖行。
    saveSkillRoute(db, {
      slot: "style_pack",
      artStyle: "2d_flat_design",
      projectType: null,
      targetKind: null,
      genre: null,
      modelRef: null,
      skillName: "style-2-d-chinese-guofeng",
      sectionKey: null,
      priority: 10,
      enabled: true,
    });
    const resolved = resolveSkillRoute(
      db,
      { slot: "style_pack", context: { artStyle: "2d_flat_design" } },
      skills,
    );
    expect(resolved?.skillName).toBe("style-2-d-chinese-guofeng");

    // 直接向 DB 塞一条同键同优先级行（绕过保存校验，模拟旧数据/并发写入）。
    db.insert(skillRoutes)
      .values({
        id: "srt_conflict",
        slot: "style_pack",
        artStyle: "2d_flat_design",
        skillName: "style-2-d-mature-urban-romance",
        priority: 10,
        enabled: true,
        updatedAt: 1,
      })
      .run();
    expect(() =>
      resolveSkillRoute(
        db,
        { slot: "style_pack", context: { artStyle: "2d_flat_design" } },
        skills,
      ),
    ).toThrowError(expect.objectContaining({ code: "skill_route_ambiguous" }) as unknown as Error);
  });

  it("未命中 fail-closed：required 抛 skill_route_miss，required:false 返回 null；命中即终点不回退", () => {
    const db = makeDb();
    expect(() =>
      resolveSkillRoute(db, { slot: "style_pack", context: { artStyle: "no_such_style" } }, skills),
    ).toThrowError(expect.objectContaining({ code: "skill_route_miss" }) as unknown as Error);
    expect(
      resolveSkillRoute(
        db,
        { slot: "style_pack", context: { artStyle: "no_such_style" }, required: false },
        skills,
      ),
    ).toBeNull();

    // 命中行指向不存在技能：是错误，不下探到更一般层级（内置 artStyle 行仍在）。
    saveSkillRoute(db, {
      slot: "style_pack",
      targetKind: "storyboard",
      artStyle: "2d_flat_design",
      projectType: null,
      genre: null,
      modelRef: null,
      skillName: "style-2-d-flat-design",
      sectionKey: null,
      priority: 0,
      enabled: true,
    });
    db.update(skillRoutes).set({ skillName: "style-ghost-pack" }).run();
    expect(() =>
      resolveSkillRoute(
        db,
        { slot: "style_pack", context: { artStyle: "2d_flat_design", targetKind: "storyboard" } },
        skills,
      ),
    ).toThrowError(
      expect.objectContaining({ code: "skill_route_skill_unknown" }) as unknown as Error,
    );
  });

  it("配置期守卫：同键同优先级 409 冲突；不可达条件组合被拒绝；未知技能被拒绝", () => {
    const db = makeDb();
    const base = {
      slot: "style_pack" as const,
      artStyle: "2d_flat_design",
      projectType: null,
      targetKind: null,
      genre: null,
      modelRef: null,
      sectionKey: null,
      priority: 0,
      enabled: true,
    };
    // 与内置行（builtin:style_pack:2-d-flat-design, priority 0）同键同优先级。
    const conflict = saveSkillRoute(db, { ...base, skillName: "style-2-d-chinese-guofeng" });
    expect(conflict).toMatchObject({ error: "skill_route_conflict" });
    // 换优先级即可保存。
    const ok = saveSkillRoute(db, {
      ...base,
      priority: 5,
      skillName: "style-2-d-chinese-guofeng",
    });
    expect("row" in ok).toBe(true);

    // 条件组合不在访问顺序中（style_pack 没有仅 modelRef 的层级）→ 永不可达，拒绝。
    const unreachable = saveSkillRoute(db, {
      ...base,
      artStyle: null,
      modelRef: "generic-image::default",
      skillName: "style-2-d-flat-design",
    });
    expect(unreachable).toMatchObject({ error: "skill_route_invalid_conditions" });

    const unknown = saveSkillRoute(db, {
      ...base,
      priority: 7,
      skillName: "style-not-installed",
    });
    expect(unknown).toMatchObject({ error: "skill_route_skill_unknown" });
  });

  it("内置行 shadow 生命周期：覆盖内置 id → overridden；删除覆盖行 → 重置为内置默认", () => {
    const db = makeDb();
    const builtinId = "builtin:style_pack:2-d-flat-design";
    saveSkillRoute(db, {
      id: builtinId,
      slot: "style_pack",
      artStyle: "2d_flat_design",
      projectType: null,
      targetKind: null,
      genre: null,
      modelRef: null,
      skillName: "style-2-d-chinese-guofeng",
      sectionKey: null,
      priority: 0,
      enabled: true,
    } as Parameters<typeof saveSkillRoute>[1]);
    expect(
      resolveSkillRoute(db, { slot: "style_pack", context: { artStyle: "2d_flat_design" } }, skills)
        ?.skillName,
    ).toBe("style-2-d-chinese-guofeng");
    const overridden = listSkillRouteSummaries(db).find((item) => item.row.id === builtinId);
    expect(overridden).toMatchObject({ builtin: true, overridden: true });

    const reset = deleteSkillRoute(db, builtinId);
    expect(reset).toMatchObject({ reset: true });
    expect(
      resolveSkillRoute(db, { slot: "style_pack", context: { artStyle: "2d_flat_design" } }, skills)
        ?.skillName,
    ).toBe("style-2-d-flat-design");
  });

  it("内置行库存对 slot 声明完备：每行条件组恰好落在其 slot 的某个访问层级", () => {
    for (const row of BUILTIN_SKILL_ROUTES) {
      const declaration = SKILL_ROUTE_SLOT_DECLARATIONS[row.slot];
      const set = (["projectType", "targetKind", "artStyle", "genre", "modelRef"] as const).filter(
        (dimension) => row[dimension],
      );
      const reachable = declaration.ladder.some(
        (level) =>
          level.length === set.length && level.every((dimension) => set.includes(dimension)),
      );
      expect(reachable, row.id).toBe(true);
      // 内置行指向的技能必须真实存在且启用（防技能库漂移）。
      expect(skills.find(row.skillName)?.enabled, row.skillName).toBe(true);
    }
  });

  describe("C-05 production_v1 routing — production_policy slot", () => {
    let db: MarkArtLandDb;

    beforeEach(() => {
      db = makeDb();
    });

    it("comic_drama routes all six responsibilities through production_policy", () => {
      for (const responsibility of [
        "validate",
        "requirements",
        "quality",
        "compile",
        "material",
        "generation",
      ] as const) {
        const resolved = resolveSkillRoute(
          db,
          {
            slot: "production_policy",
            context: { projectType: "comic_drama", targetKind: responsibility },
          },
          skills,
        );
        expect(resolved).not.toBeNull();
        expect(resolved?.skillName).toBe("comic-drama-production-policy");
        expect(resolved?.sectionKey).toBe(responsibility);
      }
    });

    it("game_promo routes all six responsibilities through production_policy", () => {
      for (const responsibility of [
        "validate",
        "requirements",
        "quality",
        "compile",
        "material",
        "generation",
      ] as const) {
        const resolved = resolveSkillRoute(
          db,
          {
            slot: "production_policy",
            context: { projectType: "game_promo", targetKind: responsibility },
          },
          skills,
        );
        expect(resolved).not.toBeNull();
        expect(resolved?.skillName).toBe("game-promo-production-policy");
        expect(resolved?.sectionKey).toBe(responsibility);
      }
    });

    it("ad_series routes all six responsibilities through production_policy", () => {
      for (const responsibility of [
        "validate",
        "requirements",
        "quality",
        "compile",
        "material",
        "generation",
      ] as const) {
        const resolved = resolveSkillRoute(
          db,
          {
            slot: "production_policy",
            context: { projectType: "ad_series", targetKind: responsibility },
          },
          skills,
        );
        expect(resolved).not.toBeNull();
        expect(resolved?.skillName).toBe("ad-series-production-policy");
        expect(resolved?.sectionKey).toBe(responsibility);
      }
    });

    it("unknown scenario does not fall back to wrong module (miss not error)", () => {
      // production_policy 的 required: false，匹配不到就返回 null。
      const resolved = resolveSkillRoute(
        db,
        {
          slot: "production_policy",
          context: { projectType: "unknown_scenario", targetKind: "validate" },
          required: false,
        },
        skills,
      );
      expect(resolved).toBeNull();
    });

    it("comic_drama validate route resolution includes correct ladder info", () => {
      const resolved = resolveSkillRoute(
        db,
        {
          slot: "production_policy",
          context: { projectType: "comic_drama", targetKind: "validate" },
        },
        skills,
      );
      expect(resolved?.explain).toBeDefined();
      expect(resolved?.explain.slot).toBe("production_policy");
      expect(resolved?.explain.chosen?.skillName).toBe("comic-drama-production-policy");
      expect(resolved?.explain.chosen?.rowId).toBe(resolved?.routeRowId);
    });

    it("comic_drama without targetKind resolves to first projectType-level match", () => {
      // 阶梯是 [["projectType", "targetKind"], ["projectType"]]：没有 targetKind 时第一层跳过，
      // 落到只按 projectType 匹配的第二层。该层每个场景只有一行（`builtin:production_policy:<projectType>`），
      // 所以命中的就是它，不存在按 targetKind 排序的取舍。
      const resolved = resolveSkillRoute(
        db,
        {
          slot: "production_policy",
          context: { projectType: "comic_drama" },
        },
        skills,
      );
      expect(resolved).not.toBeNull();
      expect(resolved?.skillName).toBe("comic-drama-production-policy");
    });
  });
});
