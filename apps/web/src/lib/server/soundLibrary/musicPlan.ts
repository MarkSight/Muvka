/**
 * 配乐规划（D-419）：按场景段聚合镜头情绪，决定整集用哪几段配乐、每段起止与电平，并安排集末钩子音。
 *
 * 纯函数：只吃分镜事实与素材库候选清单，不读库、不渲染音频；选曲对同一输入确定可复现。
 * 情绪桶词表在 `@markartland/shared` 的 `soundTaxonomy`；所有时长与电平数值是自评初值，均可注入。
 */
import { MUSIC_MOODS, type MusicBucketId } from "@markartland/shared";
import { type SoundPoolEntry, selectPoolEntry } from "./ambientPlan";

export interface MusicPlanShot {
  shotId: string;
  sceneKey: string;
  startMs: number;
  durationMs: number;
  /** 分镜 `emotion` 自由文本。 */
  emotion: string;
  hasDialogue: boolean;
}

export interface MusicPlanOptions {
  /** 短于该时长的段并入相邻段。 */
  minSegmentMs: number;
  firstFadeInMs: number;
  lastFadeOutMs: number;
  /** 段间交叉淡化时长（两侧各取该值，相邻段重叠）。 */
  crossfadeMs: number;
  /** 无对白段相对默认的配乐增益加成，dB。 */
  noDialogueBoostDb: number;
  /** 是否在集末最后一镜叠钩子音。 */
  stingEnabled: boolean;
}

/** 自评初值（D-419）。 */
export const DEFAULT_MUSIC_PLAN_OPTIONS: MusicPlanOptions = {
  minSegmentMs: 15_000,
  firstFadeInMs: 1500,
  lastFadeOutMs: 2000,
  crossfadeMs: 2000,
  noDialogueBoostDb: 3,
  stingEnabled: true,
};

type MoodBucket = Exclude<MusicBucketId, "music.hook_sting">;

/** 情绪文字归桶：按 `MUSIC_MOODS` 顺序先命中者胜；不认识返回 null（由调用方继承相邻镜头）。 */
export function classifyMood(text: string): MoodBucket | null {
  const lower = text.toLowerCase();
  if (!lower.trim()) return null;
  for (const mood of MUSIC_MOODS) {
    const keywords = [...mood.keywords.zh, ...mood.keywords.en, ...mood.keywords.ja];
    if (keywords.some((k) => lower.includes(k.toLowerCase()))) return mood.id;
  }
  return null;
}

export interface MusicSegment {
  index: number;
  bucket: MoodBucket;
  /** 库里没有该桶曲目时为 null。 */
  entryId: string | null;
  startMs: number;
  endMs: number;
  /** 曲目短于段长且声明可循环时为 true，由 `aloop` 铺满。 */
  loop: boolean;
  gainDb: number;
  fadeInMs: number;
  fadeOutMs: number;
}

export interface MusicSting {
  entryId: string;
  atMs: number;
  durationMs: number;
}

export type MusicPlanWarning =
  | { code: "music_missing"; bucket: MusicBucketId }
  | { code: "music_too_short"; bucket: MusicBucketId };

export interface MusicPlan {
  segments: MusicSegment[];
  sting: MusicSting | null;
  warnings: MusicPlanWarning[];
}

export interface MusicPlanInput {
  projectId: string;
  /** 集的稳定标识，参与选曲哈希，让不同集尽量用不同曲目。 */
  episodeKey: string;
  shots: readonly MusicPlanShot[];
  library: readonly SoundPoolEntry[];
  /** 用户关闭该集配乐时为 false；缺省为开。 */
  enabled?: boolean;
  /** 用户「换一首」的整集选择，条目 id。 */
  overrideEntryId?: string | null;
}

interface RawSegment {
  bucket: MoodBucket;
  startMs: number;
  endMs: number;
  shotIds: string[];
}

/** 每个镜头的桶：未归类的先继承前一镜，开头的继承后一镜；全都不认识时返回 null。 */
function shotBuckets(shots: readonly MusicPlanShot[]): Array<MoodBucket | null> {
  const own = shots.map((s) => classifyMood(s.emotion));
  const out = [...own];
  for (let i = 1; i < out.length; i++) out[i] = out[i] ?? out[i - 1] ?? null;
  for (let i = out.length - 2; i >= 0; i--) out[i] = out[i] ?? out[i + 1] ?? null;
  return out;
}

function mergeAdjacentSame(segments: RawSegment[]): RawSegment[] {
  const out: RawSegment[] = [];
  for (const seg of segments) {
    const last = out[out.length - 1];
    if (last && last.bucket === seg.bucket) {
      last.endMs = seg.endMs;
      last.shotIds.push(...seg.shotIds);
    } else {
      out.push({ ...seg, shotIds: [...seg.shotIds] });
    }
  }
  return out;
}

/** 反复把过短的段并入前段（开头的并入后段），直到没有过短段或只剩一段。 */
function absorbShortSegments(segments: RawSegment[], minMs: number): RawSegment[] {
  let current = mergeAdjacentSame(segments);
  for (;;) {
    const index = current.findIndex((s) => s.endMs - s.startMs < minMs);
    if (index < 0 || current.length === 1) return current;
    const short = current[index] as RawSegment;
    if (index === 0) {
      const next = current[1] as RawSegment;
      next.startMs = short.startMs;
      next.shotIds.unshift(...short.shotIds);
    } else {
      const prev = current[index - 1] as RawSegment;
      prev.endMs = short.endMs;
      prev.shotIds.push(...short.shotIds);
    }
    current.splice(index, 1);
    current = mergeAdjacentSame(current);
  }
}

export function planMusic(
  input: MusicPlanInput,
  options: Partial<MusicPlanOptions> = {},
): MusicPlan {
  const o = { ...DEFAULT_MUSIC_PLAN_OPTIONS, ...options };
  const empty: MusicPlan = { segments: [], sting: null, warnings: [] };
  const shots = [...input.shots].sort((a, b) => a.startMs - b.startMs);
  if (input.enabled === false || shots.length === 0) return empty;

  const buckets = shotBuckets(shots);
  if (buckets.every((b) => b === null)) return empty;

  // 先按场景 run 聚合，取时长占比最大的桶（并列取先出现者）。
  const raw: RawSegment[] = [];
  let runStart = 0;
  for (let i = 1; i <= shots.length; i++) {
    if (i < shots.length && shots[i]?.sceneKey === shots[runStart]?.sceneKey) continue;
    const durations = new Map<MoodBucket, number>();
    for (let k = runStart; k < i; k++) {
      const bucket = buckets[k] as MoodBucket;
      durations.set(bucket, (durations.get(bucket) ?? 0) + (shots[k]?.durationMs ?? 0));
    }
    let bucket: MoodBucket | null = null;
    let best = -1;
    for (const [b, d] of durations) {
      if (d > best) {
        bucket = b;
        best = d;
      }
    }
    const first = shots[runStart] as MusicPlanShot;
    const last = shots[i - 1] as MusicPlanShot;
    raw.push({
      bucket: bucket as MoodBucket,
      startMs: first.startMs,
      endMs: last.startMs + last.durationMs,
      shotIds: shots.slice(runStart, i).map((s) => s.shotId),
    });
    runStart = i;
  }

  const merged = absorbShortSegments(raw, o.minSegmentMs);
  const warnings: MusicPlanWarning[] = [];
  const hasDialogue = new Map(shots.map((s) => [s.shotId, s.hasDialogue]));
  const segments: MusicSegment[] = merged.map((seg, index) => {
    const picked = selectPoolEntry(
      input.library,
      seg.bucket,
      `${input.projectId}|${input.episodeKey}|${seg.bucket}|${index}`,
      input.overrideEntryId,
    );
    const length = seg.endMs - seg.startMs;
    let loop = false;
    if (!picked) {
      warnings.push({ code: "music_missing", bucket: seg.bucket });
    } else if (picked.durationMs < length) {
      if (picked.loopable) loop = true;
      else warnings.push({ code: "music_too_short", bucket: seg.bucket });
    }
    const dialogue = seg.shotIds.some((id) => hasDialogue.get(id));
    return {
      index,
      bucket: seg.bucket,
      entryId: picked?.id ?? null,
      startMs: seg.startMs,
      endMs: seg.endMs,
      loop,
      gainDb: dialogue ? 0 : o.noDialogueBoostDb,
      fadeInMs: index === 0 ? o.firstFadeInMs : o.crossfadeMs,
      fadeOutMs: index === merged.length - 1 ? o.lastFadeOutMs : o.crossfadeMs,
    };
  });

  let sting: MusicSting | null = null;
  if (o.stingEnabled) {
    const lastShot = shots[shots.length - 1] as MusicPlanShot;
    const picked = selectPoolEntry(
      input.library,
      "music.hook_sting",
      `${input.projectId}|${input.episodeKey}|music.hook_sting`,
    );
    if (!picked) {
      warnings.push({ code: "music_missing", bucket: "music.hook_sting" });
    } else {
      const end = lastShot.startMs + lastShot.durationMs;
      sting = {
        entryId: picked.id,
        atMs: Math.max(lastShot.startMs, end - picked.durationMs),
        durationMs: picked.durationMs,
      };
    }
  }
  return { segments, sting, warnings };
}
