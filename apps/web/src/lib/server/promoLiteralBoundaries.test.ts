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
