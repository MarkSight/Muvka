/**
 * 分镜规划只读校验（D-319）：分镜行写库后产出结构化警示，指出台词放不下、说话人缺参考、运镜重复、
 * 缺字段、画内文字、剧本密度失衡与场景变体缺失，供制作页与 Agent 读取。
 *
 * 纯函数：不改分镜、不读库、不调用模型；警示只带码与证据数据，文案由展示层按语言生成。
 * 所有阈值与正则都是自评初值，必须用真实分镜校准后再据此做任何拦截，因此全部可注入。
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
  /** 分集剧本字数。 */
  scriptChars: number;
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
  /** 剧本字数 / 单集秒数的上限。 */
  scriptCharsPerSecondMax: number;
  /** 剧本字数 / 镜头数的上限。 */
  scriptCharsPerShotMax: number;
  charsPerSecond: number;
  timing: Partial<ShotTimingOptions>;
}

/** 自评初值：250 字 / 30 s 来自设计稿 D-319 的剧本侧建议，每镜 150 字为审计样本粗估。 */
export const DEFAULT_STORYBOARD_PLAN_OPTIONS: StoryboardPlanOptions = {
  staticRunMin: 3,
  reverseShotPattern: /正反打|反打|过肩|over[- ]the[- ]shoulder|reverse[- ]shot|\bOTS\b/i,
  textAsContentPattern:
    /屏幕(?:上)?(?:显示|写着|弹出)|显示着|(?:白板|黑板)[^，。；]{0,6}(?:写|画)|(?:文件|文档|合同|信件|便签)[^，。；]{0,4}(?:内容|特写)|(?:内容|文字)特写|倒计时/,
  requiredFields: ["shotSize", "cameraMovement"],
  scriptCharsPerSecondMax: 250 / 30,
  scriptCharsPerShotMax: 150,
  charsPerSecond: 4.5,
  timing: {},
};

function isBlank(value: string | null | undefined): boolean {
  return value === undefined || value === null || value.trim() === "";
}

function effectiveClipMs(durationSec: number, grid: FrameGrid, fps: number): number {
  return Math.max(Math.round(durationSec * 1000), Math.round((grid.min / fps) * 1000));
}

function checkDialogue(
  shot: PlanShot,
  roster: readonly ShotAudioRosterEntry[],
  o: StoryboardPlanOptions,
  out: StoryboardPlanFinding[],
): void {
  const plan = planShotAudio({
    dialogue: shot.dialogue,
    soundEffects: [],
    roster,
  });
  if (plan.lines.length === 0) return;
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

  for (const shot of shots) {
    const missingFields = o.requiredFields.filter((f) => isBlank(shot[f]));
    if (missingFields.length > 0) {
      out.push({ code: "schema_incomplete", shotIds: [shot.id], detail: { missingFields } });
    }
    checkDialogue(shot, input.roster, o, out);
    if (o.textAsContentPattern.test(`${shot.visual} ${shot.characterAction}`)) {
      out.push({ code: "text_as_content", shotIds: [shot.id], detail: {} });
    }
    checkLightingVariant(shot, out);
  }
  checkStaticRuns(shots, o, out);
  checkReverseShots(shots, input.roster, o, out);

  const episode = input.episode;
  if (episode && shots.length > 0) {
    const perSecond = episode.durationSec > 0 ? episode.scriptChars / episode.durationSec : 0;
    const perShot = episode.scriptChars / shots.length;
    if (perSecond > o.scriptCharsPerSecondMax || perShot > o.scriptCharsPerShotMax) {
      out.push({
        code: "script_density",
        shotIds: [],
        detail: {
          scriptChars: episode.scriptChars,
          durationSec: episode.durationSec,
          shotCount: shots.length,
          charsPerSecond: Math.round(perSecond * 10) / 10,
          charsPerShot: Math.round(perShot),
        },
      });
    }
  }
  return out;
}
