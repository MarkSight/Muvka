/**
 * 场景环境床与镜头音效的挑选与排布（D-416）：回答「每个镜头铺哪条床、从床的哪个位置读、音效落在镜内几毫秒」。
 *
 * 纯函数：只吃分镜事实、resolver 产出的 cue、素材库候选清单，不读库、不渲染音频；产出交给
 * `ffmpeg.ts` 的预混参数构建去落地。挑选对同一输入确定且可复现，混音电平数值都是自评初值，均可注入。
 */
import type { SoundEntryState, SoundListeningReview, SoundQaState } from "@markartland/shared";
import type { ShotAudioMode } from "../shotAudioPlan";
import type { SoundCue } from "./soundCueResolver";

/** 素材库里一条可被挑选的条目（只含挑选所需字段）。 */
export interface SoundPoolEntry {
  id: string;
  category: string;
  durationMs: number;
  listeningReview: SoundListeningReview;
  qaState: SoundQaState;
  state: SoundEntryState;
  loopable?: boolean;
}

/** FNV-1a 32 位哈希；只要求稳定与分布大致均匀，不涉及安全。 */
function stableHash(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * 在候选里确定地挑一条：只取 active 且 QA 通过、未被拒绝的条目；有已听审通过的就只在它们里选，
 * 否则在未听审里选；`overrideId` 命中候选时优先；其余按 `hash(key)` 对按 id 排序的候选取模。
 */
export function selectPoolEntry(
  pool: readonly SoundPoolEntry[],
  category: string,
  key: string,
  overrideId?: string | null,
): SoundPoolEntry | null {
  const eligible = pool.filter(
    (e) =>
      e.category === category &&
      e.state === "active" &&
      e.qaState === "passed" &&
      e.listeningReview !== "rejected",
  );
  if (eligible.length === 0) return null;
  const override = overrideId ? eligible.find((e) => e.id === overrideId) : undefined;
  if (override) return override;
  const approved = eligible.filter((e) => e.listeningReview === "approved");
  const tier = (approved.length > 0 ? approved : eligible).sort((a, b) => a.id.localeCompare(b.id));
  return tier[stableHash(key) % tier.length] ?? null;
}

export interface DialogueWindow {
  /** 镜内毫秒，取 TTS 实测时间轴。 */
  startMs: number;
  endMs: number;
}

export interface AmbientPlanShot {
  shotId: string;
  /** 场景键：分镜场景文本归一后的结果（同义场景合并由主稿 D-321 决定）。 */
  sceneKey: string;
  /** 在整集时间线上的起点与时长，毫秒；已含转场重叠扣减。 */
  startMs: number;
  durationMs: number;
  mode: ShotAudioMode;
  cues: readonly SoundCue[];
  dialogueWindows: readonly DialogueWindow[];
}

export interface AmbientPlanOptions {
  /** 环境床默认增益，dB。 */
  ambientGainDb: number;
  /** `ambient_only` 镜头相对默认的加成，dB。 */
  ambientOnlyBoostDb: number;
  /** `silent` 镜头与「静」cue 的房间底噪增益，dB。 */
  silentGainDb: number;
  /** `tts_driven` 镜头里一次性音效的增益，dB。 */
  sfxInDialogueShotDb: number;
  sceneFadeMs: number;
  /** 一次性音效排布区间：距镜头起点至少 / 距镜头终点至少，毫秒。 */
  sfxLeadMs: number;
  sfxTailMs: number;
  /** 音效与台词起始的最小间隔，毫秒。 */
  dialogueGuardMs: number;
}

/** 自评初值（D-416）。 */
export const DEFAULT_AMBIENT_PLAN_OPTIONS: AmbientPlanOptions = {
  ambientGainDb: 0,
  ambientOnlyBoostDb: 4,
  silentGainDb: -12,
  sfxInDialogueShotDb: -3,
  sceneFadeMs: 300,
  sfxLeadMs: 250,
  sfxTailMs: 500,
  dialogueGuardMs: 150,
};

export interface BedSegment {
  shotId: string;
  role: "primary" | "extra";
  category: string;
  entryId: string;
  startMs: number;
  durationMs: number;
  /** 床内读取起点；同场景连续镜头按累计时间推进，对床长取模，不在剪切点重启。 */
  offsetMs: number;
  gainDb: number;
  /** 场景切换处与相邻段交叉淡化的时长；场景内部与首尾为 0。 */
  fadeInMs: number;
  fadeOutMs: number;
}

export interface SfxPlacement {
  shotId: string;
  category: string;
  entryId: string;
  text: string;
  /** 时间线绝对时刻，毫秒。 */
  atMs: number;
  /** `loop` 类铺满整镜时给出时长，一次性音效为 null。 */
  durationMs: number | null;
  loop: boolean;
  gainDb: number;
}

export type AmbientPlanWarning =
  | { code: "bed_missing"; shotId: string; category: string }
  | { code: "sfx_entry_missing"; shotId: string; category: string };

export interface AmbientPlan {
  beds: BedSegment[];
  sfx: SfxPlacement[];
  warnings: AmbientPlanWarning[];
}

export interface AmbientPlanInput {
  projectId: string;
  shots: readonly AmbientPlanShot[];
  library: readonly SoundPoolEntry[];
  /** 用户「换一张床」的项目级选择，键为 `场景键|类别`，值为条目 id。 */
  overrides?: Readonly<Record<string, string>>;
}

const ROOM_TONE = "amb.room_tone";

/** 把场景里连续的镜头切成一段段 run。 */
function sceneRuns(shots: readonly AmbientPlanShot[]): AmbientPlanShot[][] {
  const runs: AmbientPlanShot[][] = [];
  for (const shot of shots) {
    const last = runs[runs.length - 1];
    if (last && last[0]?.sceneKey === shot.sceneKey) last.push(shot);
    else runs.push([shot]);
  }
  return runs;
}

/** 一个场景 run 的主床类别：出现镜头最多的环境类别，并列取先出现者；没有则房间底噪。 */
function primaryBedCategory(run: readonly AmbientPlanShot[]): string {
  const counts = new Map<string, number>();
  for (const shot of run) {
    const seen = new Set<string>();
    for (const cue of shot.cues) {
      if (cue.layer !== "ambient" || cue.level === "lowest" || seen.has(cue.category)) continue;
      seen.add(cue.category);
      counts.set(cue.category, (counts.get(cue.category) ?? 0) + 1);
    }
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [category, count] of counts) {
    if (count > bestCount) {
      best = category;
      bestCount = count;
    }
  }
  return best ?? ROOM_TONE;
}

function bedGainDb(shot: AmbientPlanShot, lowest: boolean, o: AmbientPlanOptions): number {
  if (lowest) return o.silentGainDb;
  return o.ambientGainDb + (shot.mode === "ambient_only" ? o.ambientOnlyBoostDb : 0);
}

/** 把落在任一台词起始 ±guard 内的时刻推到该起始之后 guard 处，反复直到离开所有窗口。 */
function avoidDialogueStarts(localMs: number, windows: readonly DialogueWindow[], guardMs: number) {
  const starts = windows.map((w) => w.startMs).sort((a, b) => a - b);
  let t = localMs;
  for (let i = 0; i <= starts.length; i++) {
    const hit = starts.find((s) => Math.abs(t - s) < guardMs);
    if (hit === undefined) break;
    t = hit + guardMs;
  }
  return t;
}

export function planAmbient(
  input: AmbientPlanInput,
  options: Partial<AmbientPlanOptions> = {},
): AmbientPlan {
  const o = { ...DEFAULT_AMBIENT_PLAN_OPTIONS, ...options };
  const beds: BedSegment[] = [];
  const sfx: SfxPlacement[] = [];
  const warnings: AmbientPlanWarning[] = [];
  const overrideOf = (sceneKey: string, category: string) =>
    input.overrides?.[`${sceneKey}|${category}`] ?? null;

  const runs = sceneRuns(input.shots);
  runs.forEach((run, runIndex) => {
    const runStart = run[0]?.startMs ?? 0;
    const primary = primaryBedCategory(run);
    const fadeIn = runIndex > 0 ? o.sceneFadeMs : 0;
    const fadeOut = runIndex < runs.length - 1 ? o.sceneFadeMs : 0;

    run.forEach((shot, shotIndex) => {
      const lowest =
        shot.mode === "silent" ||
        shot.cues.some((c) => c.category === ROOM_TONE && c.level === "lowest");
      const categories: Array<{ category: string; role: BedSegment["role"] }> = lowest
        ? [{ category: ROOM_TONE, role: "primary" }]
        : [{ category: primary, role: "primary" }];
      if (!lowest) {
        for (const cue of shot.cues) {
          if (
            cue.layer === "ambient" &&
            cue.category !== primary &&
            !categories.some((c) => c.category === cue.category)
          ) {
            categories.push({ category: cue.category, role: "extra" });
          }
        }
      }
      for (const { category, role } of categories) {
        const picked = selectPoolEntry(
          input.library,
          category,
          `${input.projectId}|${shot.sceneKey}|${category}`,
          overrideOf(shot.sceneKey, category),
        );
        if (!picked) {
          warnings.push({ code: "bed_missing", shotId: shot.shotId, category });
          continue;
        }
        const isPrimary = role === "primary";
        beds.push({
          shotId: shot.shotId,
          role,
          category,
          entryId: picked.id,
          startMs: shot.startMs,
          durationMs: shot.durationMs,
          offsetMs: picked.durationMs > 0 ? (shot.startMs - runStart) % picked.durationMs : 0,
          gainDb: bedGainDb(shot, lowest, o),
          fadeInMs: isPrimary && shotIndex === 0 ? fadeIn : 0,
          fadeOutMs: isPrimary && shotIndex === run.length - 1 ? fadeOut : 0,
        });
      }

      const oneShots = shot.cues.filter((c) => c.layer === "sfx" && c.repeat === "one_shot");
      const lo = o.sfxLeadMs;
      const hi = Math.max(lo, shot.durationMs - o.sfxTailMs);
      for (const cue of shot.cues) {
        if (cue.layer !== "sfx") continue;
        const picked = selectPoolEntry(
          input.library,
          cue.category,
          `${input.projectId}|${shot.shotId}|${cue.category}`,
        );
        if (!picked) {
          warnings.push({ code: "sfx_entry_missing", shotId: shot.shotId, category: cue.category });
          continue;
        }
        const gainDb = shot.mode === "tts_driven" ? o.sfxInDialogueShotDb : 0;
        if (cue.repeat === "loop") {
          sfx.push({
            shotId: shot.shotId,
            category: cue.category,
            entryId: picked.id,
            text: cue.text,
            atMs: shot.startMs,
            durationMs: shot.durationMs,
            loop: true,
            gainDb,
          });
          continue;
        }
        const order = oneShots.indexOf(cue);
        const spread = lo + ((hi - lo) * (order + 0.5)) / oneShots.length;
        const wanted = cue.atSec === null ? spread : cue.atSec * 1000;
        const clamped = Math.min(Math.max(wanted, 0), hi);
        const local = avoidDialogueStarts(
          Math.round(clamped),
          shot.dialogueWindows,
          o.dialogueGuardMs,
        );
        sfx.push({
          shotId: shot.shotId,
          category: cue.category,
          entryId: picked.id,
          text: cue.text,
          atMs: shot.startMs + local,
          durationMs: null,
          loop: false,
          gainDb,
        });
      }
    });
  });
  return { beds, sfx, warnings };
}
