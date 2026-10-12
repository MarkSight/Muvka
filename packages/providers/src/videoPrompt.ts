/**
 * 视频提示词构造器：把结构化的 `VideoDesc` 翻译成各模型族要的提示词格式。
 *
 * 这些渲染器只做格式重排——只用 `VideoDesc` 里已有的字段和传入的资产名，不发明资产、台词、
 * 镜头或情节。叙事润色与提示词模板不在本模块（模板归 `promptGeneration` 归口，见 D-022）。
 *
 * 数据通道：分镜行 `videoDesc` + 资产名 + 关键帧/参考图路径 → 本模块 → `workers.ts` 的
 * 轨道提示词组装（每行一段）与 `promptGeneration` 的入队预检。
 *
 * 能力来源（D-020）：用哪个 `format`、是否支持音频、能带几张参考图，全部来自 provider 模型
 * 定义（`builtin.ts` 等，由 `videoPromptProfile` 解析），本模块不自行判断模型能力；各 format
 * 的输出由 `packages/providers/src/__tests__/videoPrompt.test.ts` 的基线断言钉住。
 *
 * 不变量：渲染器是纯函数，同样输入必得同样输出；注册表是模块级可变状态，只在导入时写入
 * （见 {@link registerVideoPromptRenderer}）；枚举文案必须覆盖 `ShotSize`/`CameraMovement`
 * 的全部取值，不允许静默兜底（契约测试逐个枚举断言）。
 */

import {
  type VideoDesc,
  type VideoPromptFormat,
  containsCjk,
  safeEnglishVisible,
  stripReferenceBindings,
  stripScreenplayMarkers,
  visibleActionBeats,
} from "@markartland/shared";

/** 一次提示词构建的输入；某 format 需要哪些字段由调用方保证。 */
export interface VideoPromptInput {
  desc: VideoDesc;
  /** `desc.assetIds` 解析出的资产名，顺序必须与 assetIds 一致（下标即对应关系）。 */
  assetNames: string[];
  /** 该段时长，单位秒；只参与词预算与结果回填，不写进提示词正文。 */
  durationSec: number;
  /** 追加在最前面的项目/导演风格片段，只含视觉风格。 */
  styleFragment?: string;
  /** 调用方给的负向文本，与方言默认负向词合并去重。 */
  negative?: string;
  /** 只有所选 workflow 声明支持音频时才渲染同步音频线索。 */
  supportsAudio?: boolean;
  /** 关键帧路径；该 format 消费关键帧时才有值。 */
  firstFramePath?: string | null;
  lastFramePath?: string | null;
  /** 身份参考图路径，按模型期望的顺序传；渲染器自行截断到模型上限。 */
  referenceImagePaths?: string[];
  /**
   * 调用方已经写好的英文「可见内容」描述（主体 + 一个可见动作 + 场景），只被 `minimax_h3_basic` 消费。
   * 含中文、引号、括号、内部 id 或对白动词时整体作废，退回通用英文句（见 {@link h3SafeEnglish}）。
   */
  visibleDescription?: string;
}

/** 构建结果：正向提示词，加上要随请求一起发的图片与时长。 */
export interface BuiltVideoPrompt {
  format: VideoPromptFormat;
  prompt: string;
  /** workflow 支持时与正向提示词分开传输；不支持负向提示的格式为 undefined。 */
  negativePrompt?: string;
  /** 图片输入，顺序即模型期望的顺序。 */
  images: string[];
  /** 原样回传输入的时长，单位秒。 */
  durationSec: number;
}

/** 渲染器返回的内容：格式名由 {@link buildVideoPrompt} 补上，渲染器不关心自己是谁。 */
export type VideoPromptRenderResult = Omit<BuiltVideoPrompt, "format">;
/** 单个模型族方言的渲染函数；纯函数，不得有副作用。 */
export type VideoPromptRenderer = (input: VideoPromptInput) => VideoPromptRenderResult;

/** 方言注册表；模块级可变状态，导入时由文件末尾的注册调用填充。 */
const videoPromptRenderers: Partial<Record<VideoPromptFormat, VideoPromptRenderer>> = {};

/**
 * 注册一个模型族方言，不改中央分发逻辑（新增 format 只需在文件末尾加一行注册）。
 * 返回撤销函数，把该 format 还原成注册前的渲染器（原本没有就删掉）；测试用它做隔离。
 */
export function registerVideoPromptRenderer(
  format: VideoPromptFormat,
  renderer: VideoPromptRenderer,
): () => void {
  const previous = videoPromptRenderers[format];
  videoPromptRenderers[format] = renderer;
  return () => {
    if (previous) videoPromptRenderers[format] = previous;
    else delete videoPromptRenderers[format];
  };
}

/** 景别枚举到提示词英文文案；`satisfies` 保证七个取值都有映射（缺一个就编译不过）。 */
const SHOT_SIZE_TEXT = {
  extreme_wide: "extreme wide shot",
  wide: "wide shot",
  full: "full shot",
  medium: "medium shot",
  medium_close: "medium close-up",
  close_up: "close-up",
  extreme_close_up: "extreme close-up",
} satisfies Record<VideoDesc["shotSize"], string>;

/**
 * 运镜枚举到提示词英文文案。类型是 `Record<string, string>` 而不是 `satisfies`：
 * 新增 `CameraMovement` 取值不会在这里编译失败，改枚举时要记得回填。
 */
const CAMERA_TEXT: Record<string, string> = {
  static: "static camera",
  pan_left: "camera pans left",
  pan_right: "camera pans right",
  tilt_up: "camera tilts up",
  tilt_down: "camera tilts down",
  push_in: "camera pushes in",
  pull_out: "camera pulls out",
  tracking: "tracking shot",
  handheld: "handheld camera",
  crane: "crane shot",
  orbit: "camera orbits the subject",
  zoom_in: "camera zooms in",
  zoom_out: "camera zooms out",
};

/** 所有格式共用的一句压制词：画面内不得出现字幕、水印、标题或界面文字。 */
const NO_ONSCREEN_TEXT = "no subtitles, no captions, no watermark, no title overlay, no UI text";

/**
 * 下游清洗（D-218，Q4a / Q4b）：分镜表内部的制作元数据不得进入任何格式的模型文本。
 * - `(开篇)` / `(承接上镜:…)` 衔接标记只留在分镜表内部，这里一律剥掉（visual / scene / 动作都可能带）；
 * - `characterAction` 经 {@link visibleActionBeats} 去掉说话人台词与「开口」类拍点，`→` 链改写成
 *   「, then」（含中文时用「，然后」），中文格式里的先后顺序信息因此不丢；
 * - 末尾的 `Reference bindings:` 块剥掉。
 * 对白不在此处理：台词走 `desc.dialogue` 通道，各格式按自己的有意行为渲染（LTX 引号台词、H3 `<d>` 语法）。
 * 无标记的纯英文动作原样通过，保证既有 baseline 不变。
 */
function cleanInput(input: VideoPromptInput): VideoPromptInput {
  const scrub = (value: string): string => stripScreenplayMarkers(stripReferenceBindings(value));
  const beats = visibleActionBeats(scrub(input.desc.characterAction));
  const joiner = containsCjk(beats.join("")) ? "，然后" : ", then ";
  return {
    ...input,
    styleFragment: input.styleFragment ? scrub(input.styleFragment) : input.styleFragment,
    desc: {
      ...input.desc,
      visual: scrub(input.desc.visual),
      scene: scrub(input.desc.scene),
      characterAction: beats.join(joiner),
    },
  };
}

/**
 * 把台词折成动作描述，只写「谁在说话」，不写台词原文（`videoPrompt.test.ts` 断言这些格式的
 * 输出不含台词文本）。有名字就点名，没名字用泛称；去重后返回，可能为空数组。
 */
function dialogueActionLines(desc: VideoDesc): string[] {
  const lines = desc.dialogue
    .map((d) => {
      if (d.kind === "narration") return "narration voiceover is present";
      if (d.kind === "inner_voice") {
        const speaker = d.speaker?.trim();
        return speaker ? `${speaker} has inner voiceover` : "inner voiceover is present";
      }
      const speaker = d.speaker?.trim();
      return speaker ? `${speaker} speaks` : "a character speaks";
    })
    .filter((line) => line.length > 0);
  return [...new Set(lines)];
}

/**
 * 通用分段提示词：风格 → 外观（场景/画面/出场资产）→ 景别 → 运镜 → 动作 → 情绪 → 灯光
 * → 对白动作 → 音效 → 无屏上文字。空字段整段跳过，不留占位。
 *
 * `includeAppearance=false` 用于关键帧格式：外观由关键帧图承载，文字里再描述会与图打架，
 * 因此场景、画面、出场资产、灯光都不写，只留运动与声音。
 */
function corePromptParts(input: VideoPromptInput, includeAppearance: boolean): string[] {
  const { desc } = input;
  const parts: string[] = [];
  if (input.styleFragment) parts.push(input.styleFragment);
  if (includeAppearance) {
    if (desc.scene) parts.push(`Scene: ${desc.scene}`);
    if (desc.visual) parts.push(desc.visual);
    if (input.assetNames.length > 0) parts.push(`Featuring: ${input.assetNames.join(", ")}`);
  }
  const shot = SHOT_SIZE_TEXT[desc.shotSize];
  if (shot) parts.push(shot);
  const camera = CAMERA_TEXT[desc.cameraMovement];
  if (camera) parts.push(camera);
  if (desc.characterAction) parts.push(`Action: ${desc.characterAction}`);
  if (desc.emotion) parts.push(`Emotion: ${desc.emotion}`);
  if (includeAppearance && desc.lighting) parts.push(`Lighting: ${desc.lighting}`);
  const lines = dialogueActionLines(desc);
  if (lines.length > 0) parts.push(`Dialogue action: ${lines.join(", ")}`);
  if (desc.soundEffects.length > 0)
    parts.push(`SFX: ${desc.soundEffects.map((effect) => effect.text).join(", ")}`);
  parts.push(NO_ONSCREEN_TEXT);
  return parts;
}

/**
 * 多参考图格式：参考图承载身份，提示词给每张图点明它是谁（`[Image N] is <资产名>.`），
 * 后面接完整分段提示词。图片原样按传入顺序发出，不截断。
 */
function renderMultiReference(raw: VideoPromptInput): VideoPromptRenderResult {
  const input = cleanInput(raw);
  const refs = input.referenceImagePaths ?? [];
  const roleLines = input.assetNames.map((name, i) => `[Image ${i + 1}] is ${name}.`);
  const prompt = [...roleLines, ...corePromptParts(input, true)].join(" ");
  return { prompt, images: refs, durationSec: input.durationSec };
}

/**
 * 首帧格式：关键帧图承载全部外观，提示词只描述运动与声音。缺首帧直接抛错——
 * 调用方必须在入队前做首帧预检（见 `promptGeneration` 的 `video_track_first_frame_missing`）。
 * History: 2026-07-02 视频轨道提示词入队缺少首帧预检 → 18 条批量任务到 worker 里才失败；
 * 见 `docs/fixlog/20260702-视频轨道提示词入队预检缺失.md`。
 */
function renderFirstFrame(raw: VideoPromptInput): VideoPromptRenderResult {
  const input = cleanInput(raw);
  if (!input.firstFramePath) throw new Error("first_frame format requires a first frame image");
  const prompt = corePromptParts(input, false).join(" ");
  return { prompt, images: [input.firstFramePath], durationSec: input.durationSec };
}

/**
 * 首尾帧格式：图片按 [首帧, 尾帧] 顺序发出，提示词显式声明「从首帧过渡到尾帧」
 * 并禁止中途出现新元素。缺任一关键帧抛错，预检同 {@link renderFirstFrame}。
 */
function renderFirstLastFrame(raw: VideoPromptInput): VideoPromptRenderResult {
  const input = cleanInput(raw);
  if (!input.firstFramePath || !input.lastFramePath) {
    throw new Error("first_last_frame format requires both keyframes");
  }
  const prompt = [
    "Transition from the first frame to the last frame.",
    ...corePromptParts(input, false),
    "No new elements may appear mid-shot.",
  ].join(" ");
  return {
    prompt,
    images: [input.firstFramePath, input.lastFramePath],
    durationSec: input.durationSec,
  };
}

/**
 * Seedance 2 方言：用 ` -- ` 分隔的结构化分段，风格片段排在最前，其余按「主体 → 场景 →
 * 画面 → 景别 → 运镜 → 动作 → 情绪 → 灯光 → 对白动作 → 音效 → 无屏上文字」排列。
 * 中文风格锚点由调用方在 `styleFragment` 里给（见 `workers.ts` 的 `artStyleVideoTags`）。
 */
function renderSeedance2(raw: VideoPromptInput): VideoPromptRenderResult {
  const input = cleanInput(raw);
  const refs = input.referenceImagePaths ?? [];
  const segments = [
    input.assetNames.length > 0 ? `subjects: ${input.assetNames.join(", ")}` : "",
    input.desc.scene ? `scene: ${input.desc.scene}` : "",
    input.desc.visual,
    SHOT_SIZE_TEXT[input.desc.shotSize] ?? "",
    CAMERA_TEXT[input.desc.cameraMovement] ?? "",
    input.desc.characterAction ? `action: ${input.desc.characterAction}` : "",
    input.desc.emotion ? `mood: ${input.desc.emotion}` : "",
    input.desc.lighting ? `lighting: ${input.desc.lighting}` : "",
    ...dialogueActionLines(input.desc).map((line) => `dialogue action: ${line}`),
    input.desc.soundEffects.length > 0
      ? `sfx: ${input.desc.soundEffects.map((effect) => effect.text).join(", ")}`
      : "",
    NO_ONSCREEN_TEXT,
  ].filter((s) => s.length > 0);
  const style = input.styleFragment ? `${input.styleFragment} -- ` : "";
  return {
    prompt: style + segments.join(" -- "),
    images: refs,
    durationSec: input.durationSec,
  };
}

/**
 * 单图生视频格式（Wan 2.6）：只吃一张首帧图，提示词压成一行
 * 「运镜, 动作, 情绪 mood, 对白动作, 无屏上文字」，不带场景与灯光描述。
 * 缺首帧抛错，预检同 {@link renderFirstFrame}。
 */
function renderWanSingleImage(raw: VideoPromptInput): VideoPromptRenderResult {
  const input = cleanInput(raw);
  if (!input.firstFramePath) throw new Error("wan_2_6_single_image requires a first frame image");
  const motion = [
    CAMERA_TEXT[input.desc.cameraMovement] ?? "static camera",
    input.desc.characterAction,
    input.desc.emotion ? `${input.desc.emotion} mood` : "",
    ...dialogueActionLines(input.desc).map((line) => `dialogue action: ${line}`),
    NO_ONSCREEN_TEXT,
  ]
    .filter((s) => s && s.length > 0)
    .join(", ");
  return {
    prompt: motion,
    images: [input.firstFramePath],
    durationSec: input.durationSec,
  };
}

/**
 * LTX 提示词的分层词预算（单位：英文单词）。预算按层分配而不是共用一个池：
 * 身份锁（`styleFragment`）有单独的上限，场景/动作/运镜/音频各自截断，这样超长的场景描述
 * 不会把身份锁挤掉（回归测试 `keeps the identity lock when scene detail exceeds its
 * layered budget`）。
 *
 * 数值来自分层词预算改造（`.markgate/backlogs/2026-08-09-game-promo-video-quality/epic-01-ltx-prompt-parity.md`），
 * 并由 `ltxPromptWordBudget` 的断言钉住（5/8/10 秒 → 130/160/180 词）。
 * `identityLockMinWords` 当前只是下限记录，渲染器未消费。
 */
export const LTX_PROMPT_CONFIG = {
  identityLockMinWords: 24,
  identityLockMaxWords: 32,
  sceneMaxWords: 18,
  actionMaxWords: 22,
  cameraMaxWords: 14,
  audioMaxWords: 18,
  minTotalWords: 120,
  maxTotalWords: 200,
} as const;

/**
 * 按片段时长算正向提示词的总词预算（单位：英文单词）：`80 + 10×秒数`，四舍五入，
 * 夹在 [minTotalWords, maxTotalWords] 之间。时长非法（NaN/Infinity）或小于 1 秒时按 1 秒算。
 */
export function ltxPromptWordBudget(durationSec: number): number {
  const seconds = Number.isFinite(durationSec) ? Math.max(1, durationSec) : 1;
  return Math.min(
    LTX_PROMPT_CONFIG.maxTotalWords,
    Math.max(LTX_PROMPT_CONFIG.minTotalWords, Math.round(80 + seconds * 10)),
  );
}

/**
 * LTX 侧的运镜文案，都是能直接接在「The camera ___」后面的谓语（`satisfies` 保证
 * `CameraMovement` 的 13 个取值都有映射）。
 */
const LTX_CAMERA_TEXT = {
  static: "stays locked off throughout the shot",
  pan_left: "makes a slow pan left to reveal the result",
  pan_right: "makes a slow pan right to reveal the result",
  tilt_up: "makes a slow tilt up to reveal the result",
  tilt_down: "makes a slow tilt down to reveal the result",
  push_in: "makes a slow dolly in to reveal the result",
  pull_out: "makes a slow dolly out to reveal the result",
  tracking: "uses a side tracking shot to follow the movement",
  handheld: "uses a gentle handheld move to follow the movement",
  crane: "uses a slow crane move to reveal the result",
  orbit: "makes a slow orbit around the subject",
  zoom_in: "makes a slow zoom in to reveal the result",
  zoom_out: "makes a slow zoom out to reveal the result",
} satisfies Record<VideoDesc["cameraMovement"], string>;

/**
 * LTX 平台的时序伪影负向词表，与调用方负向文本合并后整条发给模型。
 *
 * 清单来源未核实（原始模型文档不在仓库里）。契约测试只钉住 `morphing`、`temporal artifacts`、
 * `teleport` 三条与去重行为，改动其余条目没有测试兜底。
 */
export const LTX_ARTIFACT_NEGATIVE = [
  "morphing",
  "distortion",
  "warping",
  "flicker",
  "jitter",
  "stutter",
  "shaky camera",
  "erratic motion",
  "temporal artifacts",
  "frame blending",
  "duplicate subject",
  "jump cut",
  "teleport",
] as const;

/**
 * 把一段文本压成词数受限的短句：换行与连续空白折成单空格，超长按词截断（不重写、不摘要）。
 * `maxWords` 是英文词数上限；截断处可能落在从句中间，这是有意的——预算优先于完整性。
 */
function ltxClause(value: string, maxWords: number): string {
  const clean = value
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = clean.split(" ");
  return words.length <= maxWords ? clean : words.slice(0, maxWords).join(" ");
}

/** 收尾成一句：去掉末尾已有的句号/问号/叹号再补一个句号，避免出现 `..`。 */
function ltxSentence(value: string): string {
  return `${value.replace(/[.!?]+$/g, "").trim()}.`;
}

/** 数一段提示词里的英文词数（按空白切分，忽略空串），用于预算校验。 */
function ltxWordCount(sentences: string[]): number {
  return sentences.join(" ").split(/\s+/).filter(Boolean).length;
}

/**
 * 合并 LTX 的负向词：调用方文本 + 无屏上文字 + 伪影词表，按逗号切分、去空、去重，
 * 顺序为先调用方后内置。调用方重复的词只保留一份。
 */
function ltxNegative(input: VideoPromptInput): string {
  const supplied = [input.negative ?? "", NO_ONSCREEN_TEXT]
    .join(",")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set([...supplied, ...LTX_ARTIFACT_NEGATIVE])].join(", ");
}

/**
 * LTX 的音频线索句：最多取两条台词（引号剥掉、每条截 14 词），音效各截 8 词，
 * 用 `and` 连接，末尾统一加 `at a soft volume`（契约测试断言输出含 `soft volume`）。
 * 没有任何线索时给一句安静的底噪，不留空。
 */
function ltxAudioCue(input: VideoPromptInput): string {
  const dialogue = input.desc.dialogue
    .filter((item) => item.line.trim())
    .slice(0, 2)
    .map((item) => {
      const speaker =
        item.speaker.trim() || (item.kind === "narration" ? "The narrator" : "A character");
      const line = ltxClause(item.line.replace(/"/g, ""), 14);
      return `${speaker} says: "${line}"`;
    });
  const ambient = input.desc.soundEffects
    .map((effect) => ltxClause(effect.text, 8))
    .filter(Boolean);
  const cues = [
    ...dialogue,
    ambient.length > 0 ? `ambient sound of ${ambient.join(" and ")}` : "",
  ].filter(Boolean);
  return cues.length > 0
    ? `${cues.join(" and ")} at a soft volume`
    : "quiet ambient sound at a soft volume";
}

/**
 * LTX 方言：输出一段按时间顺序读的正向段落（不是带标签的清单），后接独立的负向词串。
 *
 * 顺序：主体 + 动作 → 身份锁（`styleFragment`）→ 场景 → 运镜 → 音频。身份锁排在前面且
 * 有独立预算，场景再长也挤不掉它。音频只在 `supportsAudio` 为真时出现（能力来自模型定义）。
 *
 * 图片输入：有首帧就用首帧；否则取最多两张参考图。结束前用 `ltxPromptWordBudget` 自检，
 * 超预算直接抛 `ltx_prompt_budget_invariant_failed`——这说明分层截断失效，属于代码 bug，
 * 不是可降级的输入问题。
 *
 * 与其它格式不同，音频线索会把台词原文写进提示词（这条格式下音频是一起生成的），
 * 同时仍靠 `NO_ONSCREEN_TEXT` 压住屏上字幕。
 */
export function renderLtxParagraph(raw: VideoPromptInput): VideoPromptRenderResult {
  const input = cleanInput(raw);
  const subject = ltxClause(input.assetNames[0] || input.desc.visual || "the subject", 10);
  const identityLock = input.styleFragment
    ? ltxClause(input.styleFragment, LTX_PROMPT_CONFIG.identityLockMaxWords)
    : "";
  const scene = ltxClause(
    input.desc.scene || input.desc.visual || "the setting",
    LTX_PROMPT_CONFIG.sceneMaxWords,
  );
  const action = ltxClause(
    input.desc.characterAction || input.desc.visual || "moves through the shot",
    LTX_PROMPT_CONFIG.actionMaxWords,
  );
  const shot = SHOT_SIZE_TEXT[input.desc.shotSize];
  const camera = ltxClause(
    LTX_CAMERA_TEXT[input.desc.cameraMovement],
    LTX_PROMPT_CONFIG.cameraMaxWords,
  );
  const audio = input.supportsAudio
    ? ltxClause(ltxAudioCue(input), LTX_PROMPT_CONFIG.audioMaxWords)
    : "";
  // 面向模型的提示词是一段按时间顺序读的自然段：先主动作，再锚定身份与场景，
  // 接着镜头演进，最后只放有能力的音频线索。分节标签刻意不发（`videoPrompt.test.ts`
  // 断言输出不含 `IDENTITY AND STYLE` 这类分节名）。
  const positiveSentences = [
    ltxSentence(`${subject} immediately ${action}`),
    identityLock ? ltxSentence(identityLock) : "",
    ltxSentence(`A ${shot} shows ${subject} in ${scene}`),
    ltxSentence(`The camera ${camera}`),
    audio ? ltxSentence(`The audio carries ${audio}`) : "",
  ].filter(Boolean);
  if (ltxWordCount(positiveSentences) > ltxPromptWordBudget(input.durationSec)) {
    throw new Error("ltx_prompt_budget_invariant_failed");
  }
  const negative = ltxNegative(input);
  const prompt = positiveSentences.join(" ");

  const images = input.firstFramePath
    ? [input.firstFramePath]
    : (input.referenceImagePaths ?? []).slice(0, 2);
  return { prompt, negativePrompt: negative, images, durationSec: input.durationSec };
}

// MiniMax H3 官方提示词结构（Full-Reference / Ref2VA 模式）。来源：MiniMax-AI/MiniMax-H3
// 的 `.claude/skills/h3-prompt-writing/references/ref-en.txt` 与 `base-en.txt`
// （2026-09-03/04 取回，已镜像到 docs/designs/2026-09-03-minimax-h3提示词适配.md 与配套
// .markgate 任务记录）。六个分节顺序固定：主体定义 subject_definitions、摘要 summary、
// 保留分析 retention_analysis、细节描述 detailed_description、整体声景 overall_soundscape、
// 非叙事配乐 non_diegetic_music。
// H3 没有负向提示概念——官方文档明确说「同一条提示词里既要求又禁止 BGM」是错误用法，
// 所以这个渲染器永远不发负向/禁止段，`negativePrompt` 保持 undefined（契约测试断言）。
/**
 * H3 单条提示词的字符上限，官方模型硬上限（见 `docs/designs/2026-09-03-minimax-h3提示词适配.md`
 * 的命名常量表）。超出时按参考图数量逐张降级，见 {@link renderMinimaxH3}。
 */
const H3_MAX_PROMPT_CHARS = 7000;

// 官方运镜词表，只含运动类型：幅度与速度由 VideoDesc.cameraIntensity 另外拼（base-en.txt
// §4.3）。下面每个动词都能自然接在「The camera ___」后面。
const H3_CAMERA_VERB: Record<string, string> = {
  static: "holds a static shot",
  pan_left: "pans left",
  pan_right: "pans right",
  tilt_up: "tilts up",
  tilt_down: "tilts down",
  push_in: "pushes in",
  pull_out: "pulls out",
  tracking: "tracks the subject",
  handheld: "shakes slightly",
  crane: "pedestals up",
  orbit: "arcs around the subject",
  zoom_in: "zooms in",
  zoom_out: "zooms out",
};

/**
 * H3 的短语清洗：换行与连续空白折成单空格并去首尾空白；值为空时用 `fallback`
 * 兜底，保证每个分节都有实际内容。
 */
function h3Clause(value: string, fallback: string): string {
  return (value || fallback)
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 拼 H3 的镜头句 `The camera <verb><限定>.`。`cameraIntensity` 为 low/high 时补上幅度与
 * 速度限定词；medium（含未提供，老数据没有这个字段）按官方指南省略，即既不加限定词也不报错。
 */
function h3CameraSentence(desc: VideoDesc): string {
  const verb = H3_CAMERA_VERB[desc.cameraMovement] ?? H3_CAMERA_VERB.static;
  // 按官方指南，中等幅度/常速不写。
  const qualifier =
    desc.cameraIntensity === "low"
      ? " with small amplitude at slow speed"
      : desc.cameraIntensity === "high"
        ? " with large amplitude at fast speed"
        : "";
  return `The camera ${verb}${qualifier}.`;
}

/**
 * Studio BasicGuider 运镜只使用经过 24 小时实测的轻量运镜；复杂摇臂、环绕和手持动作
 * 一律收敛为静态镜头，避免模型把提示词里的强烈运动画出来。
 */
const STUDIO_H3_CAMERA_VERB: Partial<Record<VideoDesc["cameraMovement"], string>> = {
  static: "holds a static shot",
  push_in: "pushes in",
  pull_out: "pulls out",
  tilt_up: "tilts up",
  tilt_down: "tilts down",
  tracking: "tracks the subject",
};

/** 将 studio H3 的镜头运动钉为一个动作，并显式给出幅度与速度。 */
function studioH3CameraSentence(desc: VideoDesc, forceSlowPushIn: boolean): string {
  const requestedMovement = forceSlowPushIn ? "push_in" : desc.cameraMovement;
  const supportedVerb = STUDIO_H3_CAMERA_VERB[requestedMovement];
  const movement = supportedVerb ? requestedMovement : "static";
  if (movement === "static") {
    return "The camera holds a static shot with zero amplitude at zero speed.";
  }
  const verb = supportedVerb ?? STUDIO_H3_CAMERA_VERB.static;
  const qualifier =
    forceSlowPushIn || desc.cameraIntensity === "low"
      ? "with small amplitude at slow speed"
      : "with moderate amplitude at steady speed";
  return `The camera ${verb} ${qualifier}.`;
}

/** H3 基础档只允许「英文可见内容」，规则见共享的 {@link safeEnglishVisible}。 */
function h3SafeEnglish(value: string | undefined): string | undefined {
  return safeEnglishVisible(value);
}

/**
 * MiniMax H3 studio BasicGuider 的简洁正向提示词：只发英文可见内容——主体、一个可见动作、场景和一个运镜。
 * 不序列化台词/旁白、不附加风格或负向提示。空镜与大远景必须带首帧，并改为小幅慢速缓推。
 *
 * 文本来源：优先 `visibleDescription`（调用方已写好的英文）；否则用 `assetNames[0]` / `characterAction` /
 * `scene` 逐项过 {@link h3SafeEnglish}，中文或含标记的字段退回通用英文，所以任何分镜行都不会把
 * `(承接上镜:…)`、`→` 链、`名字: 台词` 送给模型。`images` 只含首帧——没有首帧时不再拿人物参考图顶替，
 * 否则设定板会被当成首帧（问题 3 的一条潜在退路）。
 */
export function renderMinimaxH3Basic(input: VideoPromptInput): VideoPromptRenderResult {
  const wideShot = input.desc.shotSize === "wide" || input.desc.shotSize === "extreme_wide";
  if (wideShot && !input.firstFramePath) {
    throw new Error("minimax_h3_basic_wide_shot_requires_first_frame");
  }

  const camera = studioH3CameraSentence(input.desc, wideShot);
  const given = h3SafeEnglish(input.visibleDescription);
  let sentence: string;
  if (given) {
    sentence = /[.!?]$/.test(given) ? given : `${given}.`;
  } else {
    const subject =
      h3SafeEnglish(input.assetNames[0] ?? input.desc.visual) ?? "the visible subject";
    const scene = h3SafeEnglish(input.desc.scene || input.desc.visual) ?? "the scene";
    const beats = visibleActionBeats(input.desc.characterAction, { maxBeats: 2 });
    const action = h3SafeEnglish(beats.join(", then ")) ?? "holds a natural pose";
    sentence = `${subject} ${action} in ${scene}.`;
  }
  const images = input.firstFramePath ? [input.firstFramePath] : [];
  return { prompt: `${sentence} ${camera}`, images, durationSec: input.durationSec };
}

/**
 * 猜台词的语言标签：含 CJK 统一表意文字就标 `Chinese`，否则 `English`。
 * 混合语言（中英夹用）按含中文处理，只影响 `<d>[Language]` 标签，不改台词正文。
 */
function h3LangTag(text: string): string {
  return /[\u4e00-\u9fff]/.test(text) ? "Chinese" : "English";
}

/** 按英文习惯连接列表：1 项原样、2 项用 `and`、3 项及以上最后一项前加 `, and`。 */
function h3JoinList(items: string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0] ?? ""} and ${items[1] ?? ""}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1] ?? ""}`;
}

/**
 * 用官方说话人 ID 与 `<d>` 语法渲染台词/旁白/内心独白（base-en.txt §4.4）。
 * 说话人编号 `(S1)`、`(S2)`… 按本镜头内首次出现顺序稳定分配，同一人物（优先按
 * `characterAssetId` 映射到的资产名，其次按 speaker 名）复用同一编号。
 *
 * 画外音（旁白、内心独白）只在台词确实绑定到画面内已知主体时补官方的「嘴唇保持闭合」从句，
 * 绑不上就不补——绝不为此编造一个主体名。空台词行跳过。
 */
function h3DialogueLines(input: VideoPromptInput): string[] {
  const { desc, assetNames } = input;
  const assetNameById = new Map<string, string>();
  desc.assetIds.forEach((id, index) => {
    if (assetNames[index]) assetNameById.set(id, assetNames[index]);
  });
  const speakerIndex = new Map<string, number>();
  let nextIndex = 1;
  const lines: string[] = [];
  for (const item of desc.dialogue) {
    const line = item.line.trim();
    if (!line) continue;
    const assetName = item.characterAssetId ? assetNameById.get(item.characterAssetId) : undefined;
    const key = assetName || item.speaker.trim() || `${item.kind}:${item.speaker}`;
    if (!speakerIndex.has(key)) {
      speakerIndex.set(key, nextIndex);
      nextIndex += 1;
    }
    const sx = `(S${speakerIndex.get(key)})`;
    const label =
      assetName || h3Clause(item.speaker, item.kind === "narration" ? "The narrator" : "A voice");
    const quoted = `<d>[${h3LangTag(line)}] ${line}</d>`;
    if (item.kind === "dialogue") {
      lines.push(`${label} ${sx} says, ${quoted}`);
    } else {
      const lipsClause = assetName ? ` while ${label}'s lips remain completely closed` : "";
      lines.push(`${label} ${sx} says in an off-screen voiceover: ${quoted}${lipsClause}.`);
    }
  }
  return lines;
}

/** 六个分节拼成文本：每节一行 `key:` 加正文，节间空一行。 */
function h3SectionsText(sections: Array<{ key: string; body: string }>): string {
  return sections.map((section) => `${section.key}:\n${section.body}`).join("\n\n");
}

/**
 * MiniMax H3 的 Full-Reference / Ref2VA 渲染器：输出官方六分节结构，不发负向提示。
 *
 * 参考图最多 9 张，`<Subject N>` 编号与 `assetNames` 下标一一对应（名字缺失时用
 * `supplementary reference image N` 占位）。没有参考图时，subject_definitions 与
 * retention_analysis 两节按官方要求显式写 `N/A - no reference images...`，不留空段；
 * `non_diegetic_music` 恒为 `N/A`（`VideoDesc` 里没有音乐轨，H3 要求显式声明而不是靠省略暗示）。
 *
 * 超长降级：字符数超过 7000 时从编号最大的参考主体开始丢（即丢掉列表中靠后的参考图），
 * 重新生成各节；绝不删整节、也不编造 H3 不支持的负向段。返回的 `images` 与保留下来的
 * 参考图数量一致，因此模型收到的图与提示词里声明的 `<Subject N>` 对得上。
 */
export function renderMinimaxH3(raw: VideoPromptInput): VideoPromptRenderResult {
  const input = cleanInput(raw);
  const { desc, assetNames } = input;
  const referencePaths = (input.referenceImagePaths ?? []).slice(0, 9);

  const subjectLabel = (index: number): string =>
    h3Clause(assetNames[index] ?? "", `supplementary reference image ${index + 1}`);

  const buildSections = (referenceCount: number): string => {
    const labels = Array.from({ length: referenceCount }, (_, index) => subjectLabel(index));
    const subjectPhrases = labels.map((label, index) => `<Subject ${index + 1}> (${label})`);
    const scene = h3Clause(desc.scene, desc.visual || "the scene");
    const visual = h3Clause(desc.visual, scene);

    const subjectDefinitions =
      labels.length > 0
        ? labels
            .map(
              (label, index) =>
                `<Subject ${index + 1}> is ${label}, preserved from its reference image.`,
            )
            .join("\n")
        : "N/A - no reference images were supplied for this shot.";

    const summaryBody =
      subjectPhrases.length > 0
        ? `[reference generation] The target video features ${h3JoinList(subjectPhrases)} in ${scene}; ${visual}.`
        : `[reference generation] The target video shows ${scene}; ${visual}.`;

    const retentionAnalysis =
      labels.length > 0
        ? labels
            .map(
              (label, index) =>
                `<Subject ${index + 1}> (appears in [Shot 1]): fully_preserved - ${label}'s appearance is retained from its reference image.`,
            )
            .join("\n")
        : "N/A - no reference images were supplied for this shot.";

    const shot = SHOT_SIZE_TEXT[desc.shotSize] ?? "medium shot";
    const action = h3Clause(desc.characterAction, "moves through the shot");
    const emotionClause = desc.emotion ? `, conveying ${h3Clause(desc.emotion, "")}` : "";
    const lightingClause = desc.lighting ? ` Lighting: ${h3Clause(desc.lighting, "")}.` : "";
    const subjectMention =
      subjectPhrases.length > 0 ? ` featuring ${h3JoinList(subjectPhrases)}` : "";
    const style = h3Clause(input.styleFragment ?? "", "Cinematic style.");
    const openingSentence = /[.!?]$/.test(style) ? style : `${style}.`;
    const shotSentence =
      `[Shot 1] A ${shot} establishes ${scene}${subjectMention}. ${visual}. ${action}${emotionClause}.${lightingClause} ${h3CameraSentence(desc)}`.replace(
        /\s+/g,
        " ",
      );
    const detailedDescription = [openingSentence, shotSentence, ...h3DialogueLines(input)].join(
      " ",
    );

    const effects = desc.soundEffects.map((effect) => h3Clause(effect.text, "")).filter(Boolean);
    const soundscapeBody =
      effects.length > 0 ? `${effects.join(", ")} continue throughout the shot.` : "N/A";
    // VideoDesc 里没有音乐轨；H3 要求显式写 N/A，而不是靠省略来暗示没有 BGM。
    const musicBody = "N/A";

    return h3SectionsText([
      { key: "subject_definitions", body: subjectDefinitions },
      { key: "summary", body: summaryBody },
      { key: "retention_analysis", body: retentionAnalysis },
      { key: "detailed_description", body: detailedDescription },
      { key: "overall_soundscape", body: soundscapeBody },
      { key: "non_diegetic_music", body: musicBody },
    ]);
  };

  let referenceCount = referencePaths.length;
  let prompt = buildSections(referenceCount);
  // 降级只丢编号最大（最不重要）的参考主体，绝不删整节、也不编造 H3 不支持的负向段。
  while (prompt.length > H3_MAX_PROMPT_CHARS && referenceCount > 0) {
    referenceCount -= 1;
    prompt = buildSections(referenceCount);
  }

  return {
    prompt,
    images: referencePaths.slice(0, referenceCount),
    durationSec: input.durationSec,
  };
}

// 导入时把七个方言一次性登记进注册表。这里就是新增 format 的唯一入口：
// 加一个渲染函数再补一行注册，分发逻辑不用改。

registerVideoPromptRenderer("ltx_paragraph", renderLtxParagraph);
registerVideoPromptRenderer("minimax_h3_reference", renderMinimaxH3);
registerVideoPromptRenderer("minimax_h3_basic", renderMinimaxH3Basic);
registerVideoPromptRenderer("multi_reference", renderMultiReference);
registerVideoPromptRenderer("first_frame", renderFirstFrame);
registerVideoPromptRenderer("first_last_frame", renderFirstLastFrame);
registerVideoPromptRenderer("seedance_2", renderSeedance2);
registerVideoPromptRenderer("wan_2_6_single_image", renderWanSingleImage);

/**
 * 按 format 分发到对应渲染器，并把格式名回填进结果。format 没有注册渲染器时抛错
 * （静默退化成别的格式会让模型收到错误方言，宁可失败）。format 来自 provider 模型定义。
 */
export function buildVideoPrompt(
  format: VideoPromptFormat,
  input: VideoPromptInput,
): BuiltVideoPrompt {
  const renderer = videoPromptRenderers[format];
  if (!renderer) throw new Error(`No video prompt renderer registered for ${format}`);
  return { format, ...renderer(input) };
}
