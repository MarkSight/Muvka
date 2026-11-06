/**
 * 分镜规划检查的只读装配 owner：已存分镜展示与生成候选提交使用同一个校验器。
 * 候选只在内存合并；写入事务在删除旧内容之前调用，失败不能留下初稿或媒体副作用。
 * 场景光照变体尚无完整读取来源，因此仍不传 scene，不虚构该项检查能力。
 */
import {
  type MuvkaDb,
  assets,
  derivedAssets,
  projects,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
} from "@muvka/db";
import { normalizeStoryboardInput, resolveStoryboardAssetRefs } from "@muvka/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { assetMentionCatalog } from "./assetMentionCatalog";
import {
  type PlanShot,
  type StoryboardPlanFinding,
  type StoryboardPlanFindingCode,
  validateStoryboardPlan,
} from "./storyboardPlanValidator";
import { rowCarriesAssetRefs } from "./storyboardWrite";
import { loadAudioRoster } from "./trackAudioPlan";

type PlanRow = {
  id: string;
  sceneNo: number;
  order: number;
  durationSec: number;
  visualPrompt: string;
  videoDesc: unknown;
};
type Reference = { assetId: string; assetKind: string };

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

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

/** 项目与分集双重隔离的现有镜头快照；候选合并不改这份数据。 */
function episodeRows(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  scriptEpisodeId: string,
): PlanRow[] {
  return db
    .select()
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, scriptEpisodeId)),
    )
    .orderBy(asc(storyboards.sceneNo), asc(storyboards.order))
    .all();
}

/** 只读本集镜头的实际挂接，保留引用类型以区分底资产与衍生资产。 */
function episodeReferences(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  rows: readonly PlanRow[],
) {
  const refs = new Map<string, Reference[]>();
  if (rows.length === 0) return refs;
  for (const link of db
    .select()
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
    refs.set(link.storyboardId, [...(refs.get(link.storyboardId) ?? []), link]);
  }
  return refs;
}

/** 衍生角色引用在审计中归到父角色；不改变实际挂接的有效资产。 */
function characterReferenceResolver(db: Pick<MuvkaDb, "select">, projectId: string) {
  const characters = new Set(
    db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.type, "character")))
      .all()
      .map((asset) => asset.id),
  );
  const bases = new Map(
    db
      .select({ id: derivedAssets.id, baseAssetId: derivedAssets.baseAssetId })
      .from(derivedAssets)
      .where(eq(derivedAssets.projectId, projectId))
      .all()
      .map((asset) => [asset.id, asset.baseAssetId]),
  );
  return (refs: readonly Reference[]) => [
    ...new Set(
      refs.flatMap((ref) => {
        const id = ref.assetKind === "derived_asset" ? bases.get(ref.assetId) : ref.assetId;
        return id && characters.has(id) ? [id] : [];
      }),
    ),
  ];
}

/** 两个消费面共用事实装配与规则阈值，防止提交通过后页面再报同一问题。 */
function checkRows(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  scriptEpisodeId: string,
  rows: readonly PlanRow[],
  references: ReadonlyMap<string, Reference[]>,
): StoryboardPlanFinding[] {
  if (rows.length === 0) return [];
  const characterIds = characterReferenceResolver(db, projectId);
  const shots: PlanShot[] = [...rows]
    .sort((a, b) => a.sceneNo - b.sceneNo || a.order - b.order)
    .map((row, order) => {
      const desc = (row.videoDesc ?? {}) as Record<string, unknown>;
      const continuity = (desc.continuityState ?? {}) as Record<string, unknown>;
      return {
        id: row.id,
        order,
        sceneKey: String(row.sceneNo),
        durationSec: row.durationSec,
        shotSize: optionalText(desc.shotSize),
        cameraMovement: optionalText(desc.cameraMovement),
        lighting: optionalText(desc.lighting),
        cameraPosition: optionalText(desc.cameraPosition),
        visual: text(desc.visual) || row.visualPrompt,
        characterAction: text(desc.characterAction),
        dialogue: dialogueOf(desc.dialogue),
        referencedAssetIds: characterIds(references.get(row.id) ?? []),
        timeOfDay: optionalText(continuity.timeOfDay),
        weather: optionalText(continuity.weather),
      };
    });
  const episode = db
    .select({ id: scriptEpisodes.id })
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
    roster: loadAudioRoster(db as MuvkaDb, projectId),
    ...(episode && durationSec ? { episode: { durationSec } } : {}),
  });
}

/** 读取本集现状供页面审计；只读，不改历史分镜。 */
export function collectStoryboardPlanFindings(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  scriptEpisodeId: string,
): StoryboardPlanFinding[] {
  const rows = episodeRows(db, projectId, scriptEpisodeId);
  return checkRows(db, projectId, scriptEpisodeId, rows, episodeReferences(db, projectId, rows));
}

/**
 * 检查候选写入后的全集；调用方先校验结构化引用。rows 已经过宿主入口归一化。
 * 新行使用 rows[index] 标识，让模型能定位本次参数；定向更新保留其它镜头与未声明的引用。
 * 所有读取都按 projectId 收窄，无写入、副作用或模型调用。
 */
export function collectCandidateStoryboardPlanFindings(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  scriptEpisodeId: string,
  rows: readonly Record<string, unknown>[],
  replace: boolean,
): StoryboardPlanFinding[] {
  const existing = episodeRows(db, projectId, scriptEpisodeId);
  const references = episodeReferences(db, projectId, existing);
  const catalog = assetMentionCatalog(db as MuvkaDb, projectId);
  let proposed: (PlanRow & { writeId: string })[] = replace
    ? []
    : existing.map((row) => ({ ...row, writeId: row.id }));
  for (const [index, row] of rows.entries()) {
    const normalized = normalizeStoryboardInput(row, index);
    const previous =
      (typeof row.id === "string" ? proposed.find((item) => item.writeId === row.id) : undefined) ??
      proposed.find(
        (item) => item.sceneNo === normalized.sceneNo && item.order === normalized.order,
      );
    const id = `rows[${index}]`;
    references.set(
      id,
      rowCarriesAssetRefs(row)
        ? resolveStoryboardAssetRefs(row, catalog).refs
        : previous
          ? (references.get(previous.id) ?? [])
          : [],
    );
    proposed = proposed.filter((item) => item.id !== previous?.id);
    proposed.push({
      ...normalized,
      id,
      writeId: previous?.writeId ?? (typeof row.id === "string" ? row.id : id),
    });
  }
  return checkRows(db, projectId, scriptEpisodeId, proposed, references);
}

const REPAIR_INSTRUCTIONS: Record<StoryboardPlanFindingCode, string> = {
  dialogue_overflow:
    "Fit every line and its pauses into this shot: split at dialogue boundaries or adjust duration within the episode target. Preserve all dialogue.",
  speaker_not_referenced:
    "Bind each on-screen speaker to an existing character or its effective variant. Never invent asset IDs.",
  static_run:
    "Revise this repeated shot run to implement the scene's intended framing and camera rhythm.",
  no_reverse_shot:
    "Plan actual reverse-shot or over-the-shoulder dialogue coverage, and describe the camera positions and consistent screen directions.",
  text_as_content:
    "Convey the information through filmable action or planned post-production graphics; do not ask the image model to draw readable text.",
  schema_incomplete: "Supply all missing required camera fields using the declared schema.",
  script_density:
    "Fit plannedDurationMs and dialogueNeedMs within durationSec. Reallocate or split shots while preserving all dialogue and the project target; if the source cannot fit, report the conflict without claiming completion.",
  lighting_variant_missing:
    "Use an existing scene variant matching the shot's time and weather; do not invent references.",
};

/** 反馈保留机器码和计算证据，模型不必从界面短文猜测修改位置。 */
export function storyboardPlanRepairHints(findings: readonly StoryboardPlanFinding[]) {
  return findings.map((finding) => ({
    code: finding.code,
    paths: finding.shotIds.length ? finding.shotIds : ["episode"],
    message: REPAIR_INSTRUCTIONS[finding.code],
    evidence: finding.detail,
  }));
}
