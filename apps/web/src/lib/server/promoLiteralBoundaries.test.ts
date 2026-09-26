/**
 * D-091 字面量边界守卫：前半是源码文本扫描，后半是运行时契约。
 *
 * 为何用源码断言：要守的规则是「判断逻辑不得锚定表示层字面量」——代码里不得出现
 * 拿中文显示名做 `===` 比较的写法，数量与大小上限也不得写成裸数字。
 * 这类约束落在文本层面，行为测试覆盖不到（漏改的地方常在别的分支或别的文件），扫源码
 * 才能一次覆盖全部 14 个文件；上限常量与 schema 默认值这些能跑的就跑真实断言。
 * 被扫描文件：`D091_SOURCE_FILES` 列出的 14 个源文件。改它们的注释时注意，扫描器不剥注释，
 * 注释里不要写用 ASCII 引号包住中文再比 `===` 的示例。
 * 守护的契约：片段数上限用 `PROMO_CLIP_PLAN_MIN_COUNT` / `PROMO_CLIP_PLAN_MAX_COUNT`，
 * 上传上限用具名常量，画风/时长档用 id 或 schema 默认值，导出文件名模板保持配置项形态。
 * 来源：`docs/designs/2026-08-06-游戏宣发视频制作流程设计.md`（D-091）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUILTIN_PROVIDERS, parseLtxTierConfigRows } from "@markartland/providers";
import { GamePromoStrategySchema, LoopRecipeSchema } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE } from "./exportFilename";
import { validatePromoAssetUpload } from "./promoAssetUpload";

const repoRoot = resolve(__dirname, "../../../../..");

const D091_SOURCE_FILES = [
  "apps/web/src/app/api/projects/[projectId]/assets/upload/route.ts",
  "apps/web/src/app/api/projects/[projectId]/clip-plan/rows/generate/route.ts",
  "apps/web/src/app/p/[projectId]/delivery/page.tsx",
  "apps/web/src/app/p/[projectId]/promo_batch/page.tsx",
  "apps/web/src/components/promo/ClipPlanTable.tsx",
  "apps/web/src/components/promo/PromoPlanningFlow.tsx",
  "apps/web/src/lib/server/creativeDocumentTasks.ts",
  "apps/web/src/lib/server/exportFilename.ts",
  "apps/web/src/lib/server/promoAssetUpload.ts",
  "apps/web/src/lib/server/promoBatchValidation.ts",
  "apps/web/src/lib/server/promoClipPipeline.ts",
  "packages/providers/src/builtin.ts",
  "packages/providers/src/comfy.ts",
  "packages/shared/src/script.ts",
] as const;

function readRepoFile(path: string): string {
  return readFileSync(join(repoRoot, path), "utf8");
}

function chineseEqualityMatches(source: string): string[] {
  const matches: string[] = [];
  const patterns = [
    /(["'`])[^"'`]*[\u3400-\u9fff][^"'`]*\1\s*(?:===|!==|==|!=)/g,
    /(?:===|!==|==|!=)\s*(["'`])[^"'`]*[\u3400-\u9fff][^"'`]*\1/g,
  ];
  for (const pattern of patterns) {
    matches.push(...(source.match(pattern) ?? []));
  }
  return matches;
}

describe("D-091 literal and identifier boundaries", () => {
  it("guards new promo production files against Chinese display-name equality checks", () => {
    const violations = D091_SOURCE_FILES.flatMap((path) => {
      expect(existsSync(join(repoRoot, path)), path).toBe(true);
      return chineseEqualityMatches(readRepoFile(path)).map((match) => `${path}: ${match}`);
    });

    expect(violations).toEqual([]);
  });

  it("uses named shared constants for the 1..50 clip-plan generation boundary", () => {
    const sharedSource = readRepoFile("packages/shared/src/script.ts");
    expect(sharedSource).toContain("PROMO_CLIP_PLAN_MIN_COUNT");
    expect(sharedSource).toContain("PROMO_CLIP_PLAN_MAX_COUNT");
    expect(readRepoFile("apps/web/src/lib/server/creativeDocumentTasks.ts")).toContain(
      "PROMO_CLIP_PLAN_MIN_COUNT",
    );
    expect(
      readRepoFile("apps/web/src/app/api/projects/[projectId]/clip-plan/rows/generate/route.ts"),
    ).toContain("PROMO_CLIP_PLAN_MAX_COUNT");
  });

  it("keeps named upload limits, whitelist behavior, and configurable strategy defaults", () => {
    const uploadRoute = readRepoFile(
      "apps/web/src/app/api/projects/[projectId]/assets/upload/route.ts",
    );
    expect(uploadRoute).toContain("PROMO_IMAGE_MAX_BYTES");
    expect(uploadRoute).toContain("PROMO_IMAGE_MAX_FILES");
    expect(readRepoFile("apps/web/src/lib/server/promoAssetUpload.ts")).toContain(
      "PROMO_GAMEPLAY_VIDEO_MAX_BYTES",
    );
    expect(validatePromoAssetUpload({ type: "card_art", mimeType: "image/png", bytes: 1 })).toEqual(
      { ok: true },
    );
    expect(validatePromoAssetUpload({ type: "card_art", mimeType: "image/gif", bytes: 1 })).toEqual(
      { ok: false, code: "unsupported_media_type" },
    );

    expect(GamePromoStrategySchema.parse({ audience: "players" })).toMatchObject({
      durationTiers: [15, 30, 45, 60],
      aspectSet: ["16:9", "9:16"],
    });
    expect(
      LoopRecipeSchema.parse({
        name: "D-091",
        casting: { total: 1, leadCount: 1, supportCount: 0 },
        count: 50,
      }),
    ).toMatchObject({
      durationTiers: [15, 30, 45, 60],
      aspects: ["16:9", "9:16"],
      maxRetries: 2,
      concurrency: 1,
    });
  });

  it("checks the three model-config tiers, capability declarations, and export template", () => {
    const ltx = BUILTIN_PROVIDERS.find((provider) => provider.id === "comfyui")?.models.find(
      (model) => model.modelName === "comfyui-video-ltx",
    );
    expect(ltx).toMatchObject({
      kind: "video",
      promptFormat: "ltx_paragraph",
      supportsAudio: true,
    });

    const mapping = readRepoFile(
      existsSync(join(repoRoot, "docs/reference/LTX_TIER_MAPPING.md"))
        ? "docs/reference/LTX_TIER_MAPPING.md"
        : "docs/LTX_TIER_MAPPING.md",
    );
    const rows = mapping
      .split("\n")
      .filter((line) => line.startsWith('{"tier"'))
      .join("\n");
    expect(parseLtxTierConfigRows(rows).map((row) => row.tier)).toEqual([
      "preview",
      "master",
      "vertical",
    ]);
    expect(DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE).toBe(
      "{gameName}_{sequence}_{narrativeStyle}_{durationSec}s_{aspect}.mp4",
    );
  });
});
