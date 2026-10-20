/**
 * 分镜规划只读校验（D-319）：生成候选提交前与已存分镜读取时产出同一份结构化检查结果，指出台词放不下、说话人缺参考、运镜重复、
 * 缺字段、画内文字、剧本密度失衡与场景变体缺失，供制作页与 Agent 读取。
 *
 * 纯函数：不改分镜、不读库、不调用模型；警示只带码与证据数据，文案由展示层按语言生成。
 * 阈值与正则是可注入的规划估算；生成前检查用于驱动模型修订，不能代替成片实测。
 */
import {
  DEFAULT_SHOT_AUDIO_TIMING,
  type FrameGrid,
  type ShotAudioDialogueInput,
  type ShotAudioRosterEntry,
  type ShotTimingOptions,
  estimateLineMs,
  planShotAudio,
  planShotTiming,
} from "./shotAudioPlan";

export type StoryboardPlanFindingCode =
  | "dialogue_overflow"
  | "speaker_not_referenced"
  | "static_run"
  | "no_reverse_shot"
  | "text_as_content"
  | "schema_incomplete"
  | "script_density"
  | "lighting_variant_missing";

export interface StoryboardPlanFinding {
  code: StoryboardPlanFindingCode;
  /** 涉及的分镜 ID，按镜序排列；集层面的警示为空数组。 */
  shotIds: string[];
  detail: Record<string, string | number | string[]>;
}

/** 分镜引用的场景资产携带的光照变体事实。 */
export interface PlanScene {
  baseTimeOfDay: string | null;
  variantTimesOfDay: readonly string[];
  variantWeathers: readonly string[];
}

/** 校验所需的分镜事实；字段缺失用 undefined / null 表达，不要填默认值，否则查不出缺字段。 */
export interface PlanShot {
  id: string;
  order: number;
  /** 同一场景的归并键，如场次号或场景资产 ID。 */
  sceneKey: string;
  durationSec: number;
  shotSize?: string | null;
  cameraMovement?: string | null;
  lighting?: string | null;
  /** 机位说明（U6 将新增的字段）；暂无时留空。 */
  cameraPosition?: string | null;
  visual: string;
  characterAction: string;
  dialogue: readonly ShotAudioDialogueInput[];
  /** 首帧参考里实际挂上的角色资产 ID。 */
  referencedAssetIds: readonly string[];
  timeOfDay?: string | null;
  weather?: string | null;
  scene?: PlanScene | null;
}

export interface PlanEpisode {
  /** 项目设定的单集目标时长，秒。 */
  durationSec: number;
}

export interface ValidateStoryboardPlanInput {
  shots: readonly PlanShot[];
  roster: readonly ShotAudioRosterEntry[];
  episode?: PlanEpisode;
}

export interface StoryboardPlanOptions {
  /** 同场景连续多少镜同景别且 static 才报 `static_run`。 */
  staticRunMin: number;
  /** 视为「正反打 / 过肩」的文本模式。 */
  reverseShotPattern: RegExp;
  /** 视为「画内文字承载信息」的文本模式。 */
  textAsContentPattern: RegExp;
  /** 必须存在的 videoDesc 字段；lighting 刻意不在默认里（技能禁写光影，缺失不是缺陷）。 */
  requiredFields: readonly ("shotSize" | "cameraMovement" | "lighting")[];
  charsPerSecond: number;
  timing: Partial<ShotTimingOptions>;
}

/** 逐镜估算的初值；整集容量直接使用相同时间估算与项目目标，不计动作描述字数。 */
export const DEFAULT_STORYBOARD_PLAN_OPTIONS: StoryboardPlanOptions = {
  staticRunMin: 3,
  reverseShotPattern: /正反打|反打|过肩|over[- ]the[- ]shoulder|reverse[- ]shot|\bOTS\b/i,
  textAsContentPattern:
    /屏幕(?:上)?(?:显示|写着|弹出)|显示着|(?:白板|黑板)[^，。；]{0,6}(?:写|画)|(?:文件|文档|合同|信件|便签)[^，。；]{0,4}(?:内容|特写)|(?:内容|文字)特写|倒计时/,
  requiredFields: ["shotSize", "cameraMovement"],
  charsPerSecond: 4.5,
  timing: {},
};

function isBlank(value: string | null | undefined): boolean {
  return value === undefined || value === null || value.trim() === "";
}

function effectiveClipMs(durationSec: number, grid: FrameGrid, fps: number): number {
  return Math.max(Math.round(durationSec * 1000), Math.round((grid.min / fps) * 1000));
}

/** 追加逐镜台词检查，并返回含停顿的总需时（毫秒）；无台词返回 0。 */
function checkDialogue(
  shot: PlanShot,
  roster: readonly ShotAudioRosterEntry[],
  o: StoryboardPlanOptions,
  out: StoryboardPlanFinding[],
): number {
  const plan = planShotAudio({
    dialogue: shot.dialogue,
    soundEffects: [],
    roster,
  });
  if (plan.lines.length === 0) return 0;
  const timingOptions = { ...DEFAULT_SHOT_AUDIO_TIMING, ...o.timing };
  const timing = planShotTiming(
    plan.lines.map((l) => ({
      ms: estimateLineMs(l.text, { charsPerSecond: o.charsPerSecond }),
      speaker: l.speakerAssetId ?? (l.narrator ? "narrator" : l.speaker),
    })),
    timingOptions,
  );
  const clipMs = effectiveClipMs(shot.durationSec, timingOptions.frameGrid, timingOptions.fps);
  if (timing.needMs > clipMs) {
    out.push({
      code: "dialogue_overflow",
      shotIds: [shot.id],
      detail: {
        needMs: timing.needMs,
        clipMs,
        lineCount: plan.lines.length,
        ...(timing.split
          ? { splitReason: timing.split.reason, splitGroupCount: timing.split.groups.length }
          : { splitReason: timing.overflow ? "dialogue_overflow" : "longer_clip" }),
      },
    });
  }
  const referenced = new Set(shot.referencedAssetIds);
  const missing = [
    ...new Set(
      plan.lines
        .filter((l) => l.inFrame && l.speakerAssetId !== null)
        .map((l) => l.speakerAssetId as string)
        .filter((id) => !referenced.has(id)),
    ),
  ];
  if (missing.length > 0) {
    out.push({
      code: "speaker_not_referenced",
      shotIds: [shot.id],
      detail: { missingAssetIds: missing },
    });
  }
  return timing.needMs;
}

function checkStaticRuns(
  shots: readonly PlanShot[],
  o: StoryboardPlanOptions,
  out: StoryboardPlanFinding[],
): void {
  let run: PlanShot[] = [];
  const flush = () => {
    if (run.length >= o.staticRunMin) {
      out.push({
        code: "static_run",
        shotIds: run.map((s) => s.id),
        detail: { length: run.length, shotSize: run[0]?.shotSize ?? "" },
      });
    }
    run = [];
  };
  for (const shot of shots) {
    const isStatic = shot.cameraMovement === "static" && !isBlank(shot.shotSize);
    const head = run[0];
    const continues =
      isStatic && head && head.sceneKey === shot.sceneKey && head.shotSize === shot.shotSize;
    if (continues) {
      run.push(shot);
      continue;
    }
    flush();
    if (isStatic) run = [shot];
  }
  flush();
}

function checkReverseShots(
  shots: readonly PlanShot[],
  roster: readonly ShotAudioRosterEntry[],
  o: StoryboardPlanOptions,
  out: StoryboardPlanFinding[],
): void {
  type Entry = { shot: PlanShot; speakers: string[] };
  let segment: Entry[] = [];
  const flush = () => {
    const speakers = new Set(segment.flatMap((e) => e.speakers));
    const covered = segment.some((e) =>
      o.reverseShotPattern.test(
        [e.shot.visual, e.shot.characterAction, e.shot.cameraPosition ?? ""].join(" "),
      ),
    );
    if (speakers.size >= 2 && !covered) {
      out.push({
        code: "no_reverse_shot",
        shotIds: segment.map((e) => e.shot.id),
        detail: { speakers: [...speakers] },
      });
    }
    segment = [];
  };
  for (const shot of shots) {
    const plan = planShotAudio({ dialogue: shot.dialogue, soundEffects: [], roster });
    const speakers = plan.lines
      .filter((l) => l.inFrame && l.speakerAssetId !== null)
      .map((l) => l.speakerAssetId as string);
    if (speakers.length === 0 || (segment[0] && segment[0].shot.sceneKey !== shot.sceneKey)) {
      flush();
    }
    if (speakers.length > 0) segment.push({ shot, speakers });
  }
  flush();
}

function checkLightingVariant(shot: PlanShot, out: StoryboardPlanFinding[]): void {
  const scene = shot.scene;
  if (!scene) return;
  const missing: string[] = [];
  if (
    !isBlank(shot.timeOfDay) &&
    shot.timeOfDay !== scene.baseTimeOfDay &&
    !scene.variantTimesOfDay.includes(shot.timeOfDay as string)
  ) {
    missing.push(`timeOfDay:${shot.timeOfDay}`);
  }
  if (!isBlank(shot.weather) && !scene.variantWeathers.includes(shot.weather as string)) {
    missing.push(`weather:${shot.weather}`);
  }
  if (missing.length > 0) {
    out.push({ code: "lighting_variant_missing", shotIds: [shot.id], detail: { missing } });
  }
}

/** 对一集分镜做只读校验；返回的警示按「镜序 → 集层面」排列，不会修改输入。 */
export function validateStoryboardPlan(
  input: ValidateStoryboardPlanInput,
  options: Partial<StoryboardPlanOptions> = {},
): StoryboardPlanFinding[] {
  const o = { ...DEFAULT_STORYBOARD_PLAN_OPTIONS, ...options };
  const shots = [...input.shots].sort((a, b) => a.order - b.order);
  const out: StoryboardPlanFinding[] = [];
  let dialogueNeedMs = 0;
  let plannedDurationMs = 0;
  const timing = { ...DEFAULT_SHOT_AUDIO_TIMING, ...o.timing };

  for (const shot of shots) {
    const missingFields = o.requiredFields.filter((f) => isBlank(shot[f]));
    if (missingFields.length > 0) {
      out.push({ code: "schema_incomplete", shotIds: [shot.id], detail: { missingFields } });
    }
    dialogueNeedMs += checkDialogue(shot, input.roster, o, out);
    plannedDurationMs += effectiveClipMs(shot.durationSec, timing.frameGrid, timing.fps);
    if (o.textAsContentPattern.test(`${shot.visual} ${shot.characterAction}`)) {
      out.push({ code: "text_as_content", shotIds: [shot.id], detail: {} });
    }
    checkLightingVariant(shot, out);
  }
  checkStaticRuns(shots, o, out);
  checkReverseShots(shots, input.roster, o, out);

  const episode = input.episode;
  if (episode && episode.durationSec > 0 && shots.length > 0) {
    const targetMs = Math.round(episode.durationSec * 1000);
    if (plannedDurationMs > targetMs || dialogueNeedMs > targetMs) {
      out.push({
        code: "script_density",
        shotIds: [],
        detail: {
          durationSec: episode.durationSec,
          shotCount: shots.length,
          plannedDurationMs,
          dialogueNeedMs,
          overrunMs: Math.max(plannedDurationMs, dialogueNeedMs) - targetMs,
        },
      });
    }
  }
  return out;
}
