/**
 * 交付时间线的分层音频规划与冻结（D-416 / D-417 / D-418 / D-419）。
 *
 * 数据通道：时间线条目（轨、起点、时长）+ 分镜结构化音效 / 情绪 / 天气 + TTS 逐句时间轴 + 项目素材库条目 +
 * 项目级素材选择 → `soundCueResolver` / `ambientPlan` / `musicPlan`（纯函数）→ 每个条目的 {@link TimelineAudioFreeze}
 * → `previewDeliveryTimeline` 写进 `delivery_timeline_items.audio`（参与源指纹，之后素材库增删不改已冻结的交付）。
 * 边界：只读库，不渲染音频、不写任何行；对白 stem 与 `.srt` 不在这里，由合成 worker 按冻结结果与 TTS 时间轴现做。
 * 缺素材不阻断：`sfx_missing` / `sfx_unmapped` / `bed_missing` 等记进该条目的警告；床缺失时退到房间底噪最低档。
 * 已知局限：一个条目只冻结一张主床（同一条目内跨场景的分镜共用首镜的床）；循环类音效（键盘连敲等）冻结后按素材本身时长播放。
 */
import { type MuvkaDb, storyboards } from "@muvka/db";
import { VideoDescSchema } from "@muvka/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { OperationContext } from "./dataObjects/contracts";
import { listProjectSoundChoices } from "./dataObjects/projectSoundChoiceCommands";
import { listSoundEntries } from "./dataObjects/soundLibraryCommands";
import type { TimelineAudioFreeze } from "./deliveryTimeline";
import { planShotAudio } from "./shotAudioPlan";
import { loadShotDialogueLines } from "./shotDialogueTimeline";
import {
  type AmbientPlanShot,
  type SoundPoolEntry,
  planAmbient,
  selectPoolEntry,
} from "./soundLibrary/ambientPlan";
import { type MusicPlanShot, planMusic } from "./soundLibrary/musicPlan";
import { resolveSoundCues } from "./soundLibrary/soundCueResolver";
import { staleDialogueAudioIds } from "./storyboardDialogueAudio";
import { loadAudioRoster, trackStoryboardIds } from "./trackAudioPlan";

const ROOM_TONE = "amb.room_tone";
/** 床缺失时房间底噪兜底的增益（与 `ambientPlan` 的 `silentGainDb` 同值）。 */
const FALLBACK_BED_GAIN_DB = -12;

/** 参与规划的时间线条目：起点 / 时长是成片时间线上的绝对毫秒。 */
export interface DeliveryAudioItemInput {
  scriptEpisodeId: string;
  videoTrackId: string;
  startMs: number;
  durationMs: number;
}

/** 记进条目 `audio.qa.warnings` 的一条警告；字段按码取用。 */
export interface DeliveryAudioWarning {
  code:
    | "sfx_unmapped"
    | "sfx_missing"
    | "bed_missing"
    | "music_missing"
    | "music_too_short"
    | "sound_file_missing";
  shotId?: string;
  text?: string;
  category?: string;
  bucket?: string;
  mediaVersionId?: string;
}

export interface DeliveryAudioPlan {
  /** 与入参条目一一对应；没有任何音频层可冻结时为 `null`。 */
  freezes: Array<TimelineAudioFreeze | null>;
  warnings: DeliveryAudioWarning[][];
}

/** 场景文本归一成场景键：去空白，去掉「内 / 外 / 日 / 夜 / 清晨」类后缀；空则退回场次号。 */
export function sceneKeyOf(scene: string, sceneNo: number): string {
  const normalized = scene
    .replace(/\s+/gu, "")
    .replace(/(?:[·\-—]?(?:内|外|日|夜|清晨|黄昏|傍晚))+$/u, "");
  return normalized || `scene_${sceneNo}`;
}

/** 条目内一个分镜的位置：相对条目起点的偏移与时长（毫秒）。 */
export interface ItemShotLayout {
  storyboardId: string;
  offsetMs: number;
  durationMs: number;
}

/**
 * 把条目时长按成员分镜的 `durationSec` 比例摊给各分镜，最后一个吃舍入余数。
 * 单分镜轨（常态）就是整条目；没有成员分镜返回空数组。
 */
export function layoutItemShots(
  db: MuvkaDb,
  projectId: string,
  item: Pick<DeliveryAudioItemInput, "videoTrackId" | "durationMs">,
): ItemShotLayout[] {
  const ids = trackStoryboardIds(db, projectId, item.videoTrackId);
  if (ids.length === 0) return [];
  const rows = db
    .select({ id: storyboards.id, durationSec: storyboards.durationSec })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, ids)))
    .all();
  const weights = ids.map((id) => Math.max(1, rows.find((row) => row.id === id)?.durationSec ?? 1));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let offset = 0;
  return ids.map((storyboardId, index) => {
    const isLast = index === ids.length - 1;
    const durationMs = isLast
      ? item.durationMs - offset
      : Math.round((item.durationMs * (weights[index] ?? 1)) / total);
    const layout = { storyboardId, offsetMs: offset, durationMs };
    offset += durationMs;
    return layout;
  });
}

interface PlannedShot {
  shot: AmbientPlanShot;
  music: MusicPlanShot;
  episodeId: string;
  itemIndex: number;
  resolverWarnings: DeliveryAudioWarning[];
}

/**
 * 规划整条时间线的分层音频。`items` 须按成片顺序排列，起点已按顺序累加。
 * 素材库里没有任何可用条目时全部返回 `null`（没装素材库不产生音频层，也不产生警告噪声）。
 */
export function planDeliveryAudio(
  db: MuvkaDb,
  context: OperationContext,
  items: readonly DeliveryAudioItemInput[],
): DeliveryAudioPlan {
  const projectId = context.projectId ?? "";
  const empty: DeliveryAudioPlan = {
    freezes: items.map(() => null),
    warnings: items.map(() => []),
  };
  const entries = listSoundEntries(db, context, { state: "active" }).filter(
    (entry) => (entry.durationMs ?? 0) > 0,
  );
  if (entries.length === 0) return empty;

  const pool: SoundPoolEntry[] = entries.map((entry) => ({
    id: entry.id,
    category: entry.category,
    durationMs: entry.durationMs ?? 0,
    listeningReview: entry.listeningReview as SoundPoolEntry["listeningReview"],
    qaState: entry.qaState as SoundPoolEntry["qaState"],
    state: entry.state as SoundPoolEntry["state"],
    loopable: entry.loopable,
  }));
  const versionOf = new Map(entries.map((entry) => [entry.id, entry.mediaVersionId]));
  const eligibleCategories = new Set(
    pool
      .filter((e) => e.qaState === "passed" && e.listeningReview !== "rejected")
      .map((e) => e.category),
  );

  const choices = listProjectSoundChoices(db, context);
  const bedOverrides: Record<string, string> = {};
  const musicChoice = new Map<string, string | null>();
  for (const choice of choices) {
    if (choice.targetKind === "scene_bed" && choice.entryId) {
      bedOverrides[`${choice.targetKey}|${choice.category}`] = choice.entryId;
    }
    if (choice.targetKind === "episode_music") musicChoice.set(choice.targetKey, choice.entryId);
  }

  const roster = loadAudioRoster(db, projectId);
  const planned: PlannedShot[] = [];
  items.forEach((item, itemIndex) => {
    for (const layout of layoutItemShots(db, projectId, item)) {
      const row = db
        .select()
        .from(storyboards)
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, layout.storyboardId)))
        .get();
      if (!row) continue;
      const desc = VideoDescSchema.parse(row.videoDesc);
      const audio = planShotAudio({
        dialogue: desc.dialogue,
        soundEffects: desc.soundEffects,
        roster,
      });
      const resolved = resolveSoundCues({
        effects: desc.soundEffects,
        weather:
          desc.continuityState && "weather" in desc.continuityState
            ? (desc.continuityState.weather ?? null)
            : null,
        availableCategories: eligibleCategories,
      });
      const sceneKey = sceneKeyOf(desc.scene, row.sceneNo);
      const startMs = item.startMs + layout.offsetMs;
      planned.push({
        episodeId: item.scriptEpisodeId,
        itemIndex,
        shot: {
          shotId: row.id,
          sceneKey,
          startMs,
          durationMs: layout.durationMs,
          mode: audio.mode,
          cues: resolved.cues,
          dialogueWindows: staleDialogueAudioIds(db, projectId, [row]).has(row.id)
            ? []
            : loadShotDialogueLines(db, projectId, row.id).map((line) => ({
                startMs: line.startMs,
                endMs: line.endMs,
              })),
        },
        music: {
          shotId: row.id,
          sceneKey,
          startMs,
          durationMs: layout.durationMs,
          emotion: desc.emotion,
          hasDialogue: audio.mode === "tts_driven",
        },
        resolverWarnings: resolved.warnings.flatMap((warning): DeliveryAudioWarning[] => {
          if (warning.code === "sfx_unmapped") {
            return [{ code: "sfx_unmapped", shotId: row.id, text: warning.text }];
          }
          // 环境类别缺货由 `bed_missing` 表达，这里只报一次性音效 / 循环音效的缺货。
          const cue = resolved.cues.find((c) => c.text === warning.text);
          if (cue?.layer === "ambient") return [];
          return [
            { code: "sfx_missing", shotId: row.id, text: warning.text, category: warning.category },
          ];
        }),
      });
    }
  });
  if (planned.length === 0) return empty;

  const ambient = planAmbient({
    projectId,
    shots: planned.map((p) => p.shot),
    library: pool,
    overrides: bedOverrides,
  });
  const warnings: DeliveryAudioWarning[][] = items.map(() => []);
  const itemIndexOfShot = new Map(planned.map((p) => [p.shot.shotId, p.itemIndex]));
  for (const p of planned) warnings[p.itemIndex]?.push(...p.resolverWarnings);
  for (const warning of ambient.warnings) {
    if (warning.code !== "bed_missing") continue;
    const index = itemIndexOfShot.get(warning.shotId);
    if (index !== undefined) {
      warnings[index]?.push({
        code: "bed_missing",
        shotId: warning.shotId,
        category: warning.category,
      });
    }
  }

  // 每个集规划一次配乐；显式关闭（选择行 entryId 为 null）的集不规划配乐与钩子音。
  const episodes = [...new Set(planned.map((p) => p.episodeId))];
  const musicByEpisode = new Map(
    episodes.map((episodeId) => {
      const choice = musicChoice.get(episodeId);
      const plan = planMusic({
        projectId,
        episodeKey: episodeId,
        shots: planned.filter((p) => p.episodeId === episodeId).map((p) => p.music),
        library: pool,
        enabled: choice !== null,
        overrideEntryId: choice ?? null,
      });
      return [episodeId, plan] as const;
    }),
  );
  for (const [episodeId, plan] of musicByEpisode) {
    const first = planned.find((p) => p.episodeId === episodeId);
    if (!first) continue;
    for (const warning of plan.warnings) {
      warnings[first.itemIndex]?.push({ code: warning.code, bucket: warning.bucket });
    }
  }

  const freezes = items.map((item, itemIndex): TimelineAudioFreeze | null => {
    const shots = planned.filter((p) => p.itemIndex === itemIndex);
    const firstShot = shots[0];
    if (!firstShot) return null;
    const freeze: TimelineAudioFreeze = { sfx: [] };

    const bed = ambient.beds.find(
      (b) => b.shotId === firstShot.shot.shotId && b.role === "primary",
    );
    const bedVersion = bed ? versionOf.get(bed.entryId) : undefined;
    if (bed && bedVersion) {
      freeze.ambient = {
        entryId: bed.entryId,
        mediaVersionId: bedVersion,
        offsetMs: bed.offsetMs,
        gainDb: bed.gainDb,
      };
    } else {
      // 床缺失：退到房间底噪最低档，不让成片出现数字静音。
      const fallback = selectPoolEntry(
        pool,
        ROOM_TONE,
        `${projectId}|${firstShot.shot.sceneKey}|${ROOM_TONE}`,
        bedOverrides[`${firstShot.shot.sceneKey}|${ROOM_TONE}`],
      );
      const fallbackVersion = fallback ? versionOf.get(fallback.id) : undefined;
      if (fallback && fallbackVersion) {
        freeze.ambient = {
          entryId: fallback.id,
          mediaVersionId: fallbackVersion,
          offsetMs: item.startMs % fallback.durationMs,
          gainDb: FALLBACK_BED_GAIN_DB,
        };
      }
    }

    const shotIds = new Set(shots.map((p) => p.shot.shotId));
    for (const placement of ambient.sfx) {
      const version = versionOf.get(placement.entryId);
      if (!shotIds.has(placement.shotId) || !version) continue;
      freeze.sfx.push({
        entryId: placement.entryId,
        mediaVersionId: version,
        atMs: Math.max(0, placement.atMs - item.startMs),
        gainDb: placement.gainDb,
      });
    }

    const musicPlan = musicByEpisode.get(firstShot.episodeId);
    const itemEnd = item.startMs + item.durationMs;
    const segment = musicPlan?.segments.find(
      (s) => s.entryId && s.startMs <= item.startMs && item.startMs < s.endMs,
    );
    const segmentEntry = segment?.entryId ? pool.find((e) => e.id === segment.entryId) : undefined;
    const segmentVersion = segment?.entryId ? versionOf.get(segment.entryId) : undefined;
    if (segment?.entryId && segmentEntry && segmentVersion) {
      freeze.music = {
        entryId: segment.entryId,
        mediaVersionId: segmentVersion,
        offsetMs: (item.startMs - segment.startMs) % segmentEntry.durationMs,
        gainDb: segment.gainDb,
        fadeInMs: item.startMs === segment.startMs ? segment.fadeInMs : 0,
        fadeOutMs: itemEnd >= segment.endMs ? segment.fadeOutMs : 0,
      };
    }
    const sting = musicPlan?.sting;
    const stingVersion = sting ? versionOf.get(sting.entryId) : undefined;
    if (sting && stingVersion && sting.atMs >= item.startMs && sting.atMs < itemEnd) {
      freeze.sfx.push({
        entryId: sting.entryId,
        mediaVersionId: stingVersion,
        atMs: sting.atMs - item.startMs,
        gainDb: 0,
      });
    }

    const hasLayer = freeze.ambient || freeze.music || freeze.sfx.length > 0;
    return hasLayer ? freeze : null;
  });

  return { freezes, warnings };
}
