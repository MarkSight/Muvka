/**
 * 分镜规划警示的库装配（D-319 / D-322 最小形态）：读一集已落库的分镜行，交给只读校验器，返回警示。
 *
 * 数据通道：`storyboards.video_desc`（原始 JSON，不经 schema 默认值，才查得出缺键）+ 首帧参考
 * （`storyboard_assets` 里的角色资产）+ 项目单集目标时长 + 分集剧本字数 → `validateStoryboardPlan`。
 * 边界：只读；现算不落库——警示是分镜的派生结论，存下来只会过期。写库路径（agent 的分镜写入工具）
 * 与制作页读取路径都调这一个函数。
 * 局限：场景光照变体（`lighting_variant_missing`）需要场景资产的变体事实，目前没有可读来源，这里不传 `scene`，
 * 该项不会产出；资产的变体模型落地后再接。
 */
import {
  type MarkArtLandDb,
  assets,
  projects,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
} from "@markartland/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  type PlanShot,
  type StoryboardPlanFinding,
  validateStoryboardPlan,
} from "./storyboardPlanValidator";
import { loadAudioRoster } from "./trackAudioPlan";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 缺键或非字符串视为缺失（`undefined`），空串保留——校验器据此区分「没写」与「写了空」。 */
function optionalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function dialogueOf(value: unknown): PlanShot["dialogue"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.line !== "string") return [];
    return [
      {
        characterAssetId: typeof item.characterAssetId === "string" ? item.characterAssetId : null,
        speaker: text(item.speaker),
        line: item.line,
        kind: text(item.kind),
      },
    ];
  });
}

/** 对一集分镜做只读校验；集内没有分镜返回空数组。 */
export function collectStoryboardPlanFindings(
  db: MarkArtLandDb,
  projectId: string,
  scriptEpisodeId: string,
): StoryboardPlanFinding[] {
  const rows = db
    .select()
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, scriptEpisodeId)),
    )
    .orderBy(asc(storyboards.sceneNo), asc(storyboards.order))
    .all();
  if (rows.length === 0) return [];

  const referenced = new Map<string, string[]>();
  const characterIds = new Set(
    db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.type, "character")))
      .all()
      .map((asset) => asset.id),
  );
  for (const link of db
    .select({ storyboardId: storyboardAssets.storyboardId, assetId: storyboardAssets.assetId })
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        inArray(
          storyboardAssets.storyboardId,
          rows.map((row) => row.id),
        ),
      ),
    )
    .orderBy(asc(storyboardAssets.order))
    .all()) {
    if (!characterIds.has(link.assetId)) continue;
    referenced.set(link.storyboardId, [...(referenced.get(link.storyboardId) ?? []), link.assetId]);
  }

  const shots: PlanShot[] = rows.map((row, index) => {
    const desc = (row.videoDesc ?? {}) as Record<string, unknown>;
    const continuity = (desc.continuityState ?? {}) as Record<string, unknown>;
    return {
      id: row.id,
      order: index,
      sceneKey: String(row.sceneNo),
      durationSec: row.durationSec,
      shotSize: optionalText(desc.shotSize),
      cameraMovement: optionalText(desc.cameraMovement),
      lighting: optionalText(desc.lighting),
      cameraPosition: optionalText(desc.cameraPosition),
      visual: text(desc.visual) || row.visualPrompt,
      characterAction: text(desc.characterAction),
      dialogue: dialogueOf(desc.dialogue),
      referencedAssetIds: referenced.get(row.id) ?? [],
      timeOfDay: optionalText(continuity.timeOfDay),
      weather: optionalText(continuity.weather),
    };
  });

  const episodeRow = db
    .select({ content: scriptEpisodes.content })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  const durationSec = db
    .select({ durationSec: projects.episodeDurationSec })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get()?.durationSec;

  return validateStoryboardPlan({
    shots,
    roster: loadAudioRoster(db, projectId),
    ...(episodeRow && durationSec
      ? { episode: { scriptChars: episodeRow.content.length, durationSec } }
      : {}),
  });
}
