/**
 * ComfyUI workflow 适配（纯逻辑那一半）：把 API 格式的 workflow 图翻成注入点，并生成可提交的副本。
 *
 * provider 与模型族：本地 ComfyUI 0.34.3，跑 MiniMax H3 Config A（文生图 / 文生视频 / 图生视频 /
 * 多参考视频）以及经典的 LoadImage + CLIPTextEncode 图（含 LTX 的 length 计算链）。
 * 带 fs、multipart 与 HTTP 的那一半在 `apps/web/src/lib/server/comfyClient.ts`：单请求超时、
 * 瞬时连接重试，以及鉴权/参数错误与 5xx、网络抖动的区分都在那里；本文件只做可单测的纯函数。
 *
 * 故障处理的差异（细节见 `comfyClient.ts`）：瞬时连接错误（ECONNRESET、socket hang up 等）与
 * 单请求超时重试 2 次；生成期间的轮询遇到连接抖动只跳过这一 tick，继续等到轮询预算用尽；
 * 提交被拒（非 2xx）或返回 `node_errors` 立即失败且不重试——本地 ComfyUI 无鉴权，没有
 * 「401 换 key」这条分支，参数错误与工作流错误走同一条失败路径。轮询超时按「生成超时」报错，
 * 不当作生成失败；预算可用 `MUVKA_COMFY_POLL_TIMEOUT_MS` 覆盖。
 *
 * 能力契约来源：`productionProfiles.ts` 的 `COMFYUI_LOCAL_GENERATION_PROFILES`（4 条 profile，
 * 用稳定 id 绑定 `comfy-workflows/` 下的 4 个 workflow 文件）与契约测试
 * `packages/providers/src/__tests__/comfy.test.ts`。只写这两处证实过的能力；没证实的标「未核实」。
 * 本文件被 `apps/web/src/lib/server/promoLiteralBoundaries.test.ts` 按源码文本扫描（D-013）：
 * 注释里不得出现 ASCII 引号包住中文再接等值比较运算符的片段。
 *
 * workflow 文件名 → 节点 id → 参数：`comfy-workflows/*.json` 是外部不可变契约（D-011，绝不修改），
 * 因此节点映射全部靠 `analyzeComfyWorkflow` 从 graph 里探测，不写死 id：
 *   - 提示词：H3 条件节点的 `prompt`，或正向 `CLIPTextEncode` 的 text；
 *   - 参考图/音频：图中的边（`linkSlots`），容量由 H3 autogrow 组与 LoadImage/LoadAudio 数量决定；
 *   - 时长：标题像 秒/second/duration 的节点；帧数：`length` 输入或标题像 帧数/frames 的节点；
 *   - 宽高：Empty/Latent 节点或 H3 节点的 width/height；输出节点按 `OUTPUT_PRIORITY` 选。
 *
 * 请求里发什么、不发什么：
 *   - 发：提示词、上传后的文件名（图/音频）、秒数与按 fps 换算的帧数、宽高、seed（每个采样器输入都写）；
 *   - 刻意不发：负向提示词（H3 是 CFG 蒸馏，图上没有负向条件输入；只有真探测到负向
 *     `CLIPTextEncode` 才发）、独立的音频开关（H3 与经典图都在同一次生成里出声，没有开关可切）、
 *     超出探测容量的参考素材（按 `imagePaths` / `linkSlots` 截断）。
 */
import {
  type GenerationMode,
  type InputContract,
  InputContractSchema,
  defaultStableHash,
} from "@muvka/shared";

/** 一个 ComfyUI API 格式节点：输入表 + 节点类型 + 可选的展示标题。 */
export interface ComfyNode {
  inputs: Record<string, unknown>;
  class_type: string;
  _meta?: { title?: string };
}
/** API 格式的 workflow 图：节点 id → 节点。id 是字符串数字，遍历时按数值排序。 */
export type ComfyGraph = Record<string, ComfyNode>;

/**
 * ReferenceLatent「梯子」：Flux 系 edit/reference workflow 的加性参考图结构。
 * 一张基础 text→image 图（正向/负向 CLIPTextEncode）外面叠了 N 组 ReferenceLatent，
 * 每组加一张图，并把采样器的 conditioning 接到更上一级。识别出它以后，同一份 workflow
 * 就能吃 0..N 张图：采样器指向与张数匹配的那一级，没用到的组在提交前丢掉。
 * 构造方式与外部参考厂商按张数拼 workflow 的做法一致，但这里是从图上推导，不写死节点 id。
 */
export interface ComfyReferenceChain {
  samplerNodeId: string;
  positiveKey: string;
  negativeKey: string;
  /** 喂 k 张图时接进采样器的 conditioning 节点；下标 0..capacity。 */
  positiveByCount: string[];
  negativeByCount: string[];
  /** 每组对应的图片加载节点，按参考顺序排列；长度 = capacity。 */
  imageLoaders: string[];
}

/** 引擎要注入的每个值落在哪里，全部由 graph 探测得来。 */
export interface ComfyWorkflowMapping {
  kind: "image" | "video";
  /** 按顺序排列的 LoadImage 目标，一个参考位一条；长度 = 容量。 */
  imagePaths: string[];
  /** 标题能认出首帧/尾帧时，按角色区分的帧位。 */
  imageSlots?: ComfyImageSlot[];
  /** 按顺序排列的 LoadAudio 目标——音频驱动（lipsync）视频的驱动片段。 */
  audioPaths: string[];
  promptPath?: string;
  /** 负向 CLIPTextEncode 注入点，用于抑制词。 */
  negativePromptPath?: string;
  /** 标题为「秒数」/seconds 的 INTConstant 节点——收原始秒数。 */
  durationPath?: string;
  /**
   * 视频 latent 的帧数目标：节点的 `length` 输入，或标题为 帧数/总帧数/frames/length 的
   * INTConstant 节点。收的是秒数换算后的帧数（见 `framesForDuration`），与秒数节点分开。
   */
  frameLengthPath?: string;
  /** workflow 自己声明的输出 fps（帧率/fps 节点的值），决定秒→帧的换算。 */
  fps?: number;
  /** EmptyLatent/EmptyImage 等节点上定义输出像素的 width+height。 */
  dimensionPaths: { width: string; height: string }[];
  /** 所有可随机的 seed 输入（KSampler.seed / SamplerCustom.noise_seed）。 */
  seedPaths: string[];
  /** 输出文件所在的 Save/Create 节点。 */
  outputNodeId?: string;
  /**
   * 蒙版编辑的两个注入点，只在「编辑原图加载节点 + 颜色通道蒙版加载节点」同时存在时出现；
   * 编辑原图的加载节点因此不再计入 `imagePaths`。
   */
  editSourcePath?: string;
  editMaskPath?: string;
  /** 图上存在 ReferenceLatent 梯子时出现，此时参考图可 0..N 张。 */
  referenceChain?: ComfyReferenceChain;
  /**
   * MiniMax H3 的关键帧/omni 参考输入。这些是图上的边，引擎要接一个加载节点，
   * 而不是往文件名 widget 里写值。
   */
  linkSlots?: ComfyLinkSlot[];
  /** `frameLengthPath` 对齐的网格；缺省是旧的 4n+1 视频 latent 网格，H3 用 17n+5。 */
  frameGrid?: ComfyFrameGrid;
  /** 模型要求的宽高对齐步长（H3: 32）。 */
  dimensionStep?: number;
  /** 像素面积硬上限，超出的请求会被缩小（H3: 768×1344）。 */
  maxPixels?: number;
  /** 该 workflow 自己会出声（H3 输出原生立体声音轨）。 */
  generatesAudio?: boolean;
  /** 图里含 H3 条件节点时，属于哪个 H3 任务族。 */
  h3Task?: "fl2va" | "ref2va";
  /** 这份外部 workflow JSON 的稳定标识（内容 hash）。 */
  workflowHash: string;
  /** 探测出的输入/输出映射的稳定标识。 */
  mappingHash: string;
  /** 按实际图拓扑选出的提示词编译阶段。 */
  promptStage: "creative_instruction" | "h3_rewrite";
  /** 探测出的图能直接接收、不需要临时造边的模式集合。 */
  supportedModes: GenerationMode[];
}

/** 一个按角色命名的图片位；`required` 只在标题认出首帧时为 true。 */
export interface ComfyImageSlot {
  path: string;
  field: string;
  role: "first_frame" | "last_frame" | "identity_ref";
  required: boolean;
}

/**
 * Qwen-Image 2.1 的合成文本编码节点：`prompt` / `negative_prompt` 是字面量 widget，
 * 参考图作为 `images.image_N` 边接入文本编码器。cfg 为 1 时负向不起作用，但仍要探测到供注入。
 */
const QWEN_IMAGE_TEXT_ENCODE = "TextEncodeQwenImage21";

// ── MiniMax H3 条件节点 ───────────────────────────────────────────────────
/**
 * H3 是 omni-modal 视频模型：它的 ComfyUI 节点把 IMAGE/AUDIO 输入当作图上的边（不是文件名 widget），
 * 片长用 17k+5 网格上的帧数表达。这与探测器最初支持的 LoadImage + CLIPTextEncode + INTConstant
 * 形状不同，所以给它单独的 slot 类型与时长/分辨率网格。
 */

/** H3 图生视频条件节点，属 fl2va 族。 */
export const H3_IMAGE_TO_VIDEO = "MiniMaxH3ImageToVideo";
/** H3 多参考条件节点，属 ref2va 族。 */
export const H3_REFERENCE_TO_VIDEO = "MiniMaxH3ReferenceToVideo";
/** H3 的音视频空 latent 节点（video 与 audio 两路 latent）。 */
export const H3_EMPTY_LATENT = "EmptyMiniMaxH3LatentAV";
/**
 * H3 的加引导节点；它挂的 image 加载器不算通用参考槽位，`audio` 输入本身按 audio_follow
 * 边槽暴露（studio 口型模板把配音音轨挂在这里）。
 */
export const H3_ADD_GUIDE = "MiniMaxH3AddGuide";

/**
 * H3 的 latent 长度是 24 fps 下 17k+5 网格上的帧数：5、22、39……训练范围约 124（≈5 s）到
 * 362（≈15 s），超出范围的行为没验证过，所以请求往里夹取而不是外推。
 */
export const H3_FRAME_GRID = { step: 17, offset: 5, min: 124, max: 362 };
/** 模型训练时的像素面积上限，单位 px：768 × 1344；更大的请求会被缩小。 */
export const H3_MAX_PIXELS = 768 * 1344;
/** 宽高必须落在该步长上，单位 px。 */
export const H3_DIMENSION_STEP = 32;
/** H3 的输出帧率，单位 fps；它总是输出原生立体声。 */
export const H3_FPS = 24;

/**
 * 从 ComfyUI 图里判断 H3 任务模式：只有 `MiniMaxH3ImageToVideo` 节点返回 `fl2va`，
 * 含 `MiniMaxH3ReferenceToVideo` 节点返回 `ref2va`，没有 H3 条件节点（纯文生图或
 * 经典视频 latent 图）返回 `undefined`。
 *
 * 纯读、确定性、不改图，可以在任何注入/改写之前调用。
 */
export function resolveH3Mode(graph: ComfyGraph): "fl2va" | "ref2va" | undefined {
  let refFound = false;
  let imgFound = false;

  for (const id of Object.keys(graph)) {
    const cls = graph[id]?.class_type;
    if (cls === H3_REFERENCE_TO_VIDEO) {
      refFound = true;
    } else if (cls === H3_IMAGE_TO_VIDEO) {
      imgFound = true;
    }
  }

  if (refFound) return "ref2va";
  if (imgFound) return "fl2va";
  return undefined;
}

/** 一条 ComfyUI 的 IMAGE/AUDIO 输入其实是图上的边，所以必须指向一个加载节点。 */
export interface ComfyLinkSlot {
  /** 节点输入路径，例如 `136.inputs.ref_images.ref_image_0`。 */
  path: string;
  /** 投影层往这个字段填值的键。 */
  field: string;
  role: "first_frame" | "last_frame" | "identity_ref" | "motion_video" | "audio_follow";
  required: boolean;
  /** `audio` 槽接 LoadAudio，其余接 LoadImage。 */
  kind: "image" | "video" | "audio";
  /** 图上已经喂这个输入的加载节点（如果作者接了的话）。 */
  loader?: { nodeId: string; widgetKey: string };
}

/** workflow 的帧数输入要对齐的网格（缺省为旧的 4n+1）。 */
export interface ComfyFrameGrid {
  step: number;
  offset: number;
  min: number;
  max: number;
}

/**
 * `MiniMaxH3ReferenceToVideo` 上的一组 autogrow 参考输入。ComfyUI 把 autogrow 展开成点号 id
 * `<组名>.<前缀><序号>`，序号从 0 开始（ref_images.ref_image_0 … ref_image_8）。
 * 每组都是可选的（min 0），所以图必须容忍只接其中任意一部分。
 */
const H3_AUTOGROW_GROUPS = [
  {
    re: /^(?:ref_images\.)?ref_image_(\d+)$/,
    role: "identity_ref",
    kind: "image",
    max: 9,
  },
  {
    re: /^(?:ref_videos\.)?ref_video_(\d+)$/,
    role: "motion_video",
    kind: "video",
    max: 3,
  },
  {
    re: /^(?:ref_audios\.)?ref_audio_(\d+)$/,
    role: "audio_follow",
    kind: "audio",
    max: 3,
  },
] as const;

/** 会把秒数换算成帧数的节点类名。 */
const SEC_TO_FRAME_CLASSES = new Set([
  "ComfyMathExpression",
  "MathExpression",
  "SimpleMath+",
  "SimpleMath",
]);

const NEGATIVE_RE = /neg|负/i;
const SECONDS_RE = /秒|second|duration/i;
// 帧数节点：`length` 输入（Empty*LatentVideo、Wan/LTXV）或标题含 帧数/总帧数/frames/length 的节点。
// 刻意与秒数节点分开：同时暴露两者的图，秒数写一处、帧数写另一处。
const FRAMES_RE = /帧数|总帧数|frame|length/i;
const FPS_RE = /帧率|帧速|fps|frame.?rate/i;
/** workflow 没声明 fps 时用的 ComfyUI 默认帧率（Hunyuan/Comfy 都是这个值）。 */
const DEFAULT_FPS = 24;
/** 输出节点的优先级：越靠前越先选，避免多个 Save 节点时选错文件。 */
const OUTPUT_PRIORITY = ["SaveVideo", "CreateVideo", "VHS_VideoCombine", "SaveImage", "SaveAudio"];

/** 输出节点是否真的接了媒体输入——没接的输出节点会被 `probeComfyWorkflow` 拒收。 */
function outputNodeHasInput(node: ComfyNode): boolean {
  const keys = ["video", "videos", "image", "images", "audio", "gifs"];
  if (
    keys.some((key) => {
      const value = node.inputs[key];
      return Array.isArray(value) && typeof value[0] === "string";
    })
  )
    return true;
  // 旧版 SaveImage 导出的 API JSON 里可能没有输出边，只留了文件名前缀；保留这种兼容，
  // 但仍然拒收完全没有输出节点的情况，以及所有没有媒体边的视频输出。
  return node.class_type === "SaveImage" && typeof node.inputs.filename_prefix === "string";
}

/** 稳定序列化：对象键排序后输出，供 `workflowHash`/`mappingHash` 复现。 */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
    .join(",")}}`;
}
/**
 * 外部 LTX workflow 有时用「INTConstant → 数学节点」链算 latent 长度。这几个节点类型是唯一安全的
 * 兜底目标：在提交用的副本上改写 `length` 可以绕开该链，同时不动用户自己的 workflow 文件。
 */
const LTX_DURATION_NODE_TYPES = new Set(["EmptyLTXVLatentVideo", "EmptyLTXVLatentVideoAudio"]);

const EDIT_SOURCE_TITLE_RE = /edit[\s_-]?source|源图/i;
/** 红 / 绿 / 蓝通道蒙版加载节点才算编辑蒙版。 */
const EDIT_MASK_COLOR_CHANNELS = new Set(["red", "green", "blue"]);

/** 节点的展示标题；没有标题时返回空串（后面的正则匹配都按空串处理）。 */
function title(node: ComfyNode): string {
  return node._meta?.title ?? "";
}

/** 读节点的数值输入；不是数字（比如是一条边）时返回 undefined。 */
function numericInput(node: ComfyNode, key: string): number | undefined {
  const v = node.inputs[key];
  return typeof v === "number" ? v : undefined;
}

/** INTConstant/PrimitiveInt 的字面值；输入是链而不是字面量时返回 undefined。 */
function constValue(node: ComfyNode): number | undefined {
  return numericInput(node, "value");
}

/**
 * 把片段时长（秒）换算成合法的 ComfyUI latent 帧数。
 *
 * 视频 latent 的 length 必须是 `n * step + 1`：旧的默认 widget step 是 4
 * （Hunyuan 默认 25 = 4·6+1，Wan 81 = 4·20+1）。先 round(秒·fps)，再吸附到最近的合法值。
 * step 非正、非整数或非有限值时退回旧 step，避免调用方产出不合法的 latent 长度。
 */
export function framesForDuration(seconds: number, fps: number, step = 4, offset = 1): number {
  const safeStep = Number.isInteger(step) && step > 0 ? step : 4;
  const safeOffset = Number.isInteger(offset) ? offset : 1;
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_FPS;
  const raw = Math.round(safeSeconds * safeFps);
  const snapped = Math.round((raw - safeOffset) / safeStep) * safeStep + safeOffset;
  return Math.max(1, snapped);
}

/** workflow 没声明网格时用的旧 4n+1 视频 latent 网格（max 不设限）。 */
const LEGACY_FRAME_GRID: ComfyFrameGrid = {
  step: 4,
  offset: 1,
  min: 1,
  max: Number.MAX_SAFE_INTEGER,
};

/**
 * 把时长换算成帧数并吸附到 workflow 的网格上，再夹进它的合法区间。
 * MiniMax H3 用 17n+5，且只在约 124–362 帧上训练过，所以 3 s 的请求会变成最短的已训练片段，
 * 而不是没验证过的外推。网格非法（step 非正、min/max 不合理等）时退回 4n+1。
 */
export function framesForGrid(seconds: number, fps: number, grid?: ComfyFrameGrid): number {
  const validGrid =
    grid &&
    Number.isInteger(grid.step) &&
    grid.step > 0 &&
    Number.isInteger(grid.offset) &&
    Number.isInteger(grid.min) &&
    Number.isInteger(grid.max) &&
    grid.min >= 1 &&
    grid.max >= grid.min;
  const g = validGrid ? { ...LEGACY_FRAME_GRID, ...grid } : LEGACY_FRAME_GRID;
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_FPS;
  const raw = Math.round(safeSeconds * safeFps);
  const snapped = Math.round((raw - g.offset) / g.step) * g.step + g.offset;
  return Math.min(g.max, Math.max(g.min, snapped));
}

/** 按 workflow 的帧网格换算后，片段真正的帧数与时长。 */
export function effectiveComfyDuration(
  seconds: number,
  mapping: Pick<ComfyWorkflowMapping, "fps" | "frameGrid">,
): { frameCount: number | null; fps: number | null; durationMs: number } {
  const fps = mapping.fps ?? null;
  if (!mapping.frameGrid && !mapping.fps) {
    // 图里既没有帧网格也没有 fps：时长不被量化，直接按秒回报，且不谎报帧数。
    return { frameCount: null, fps: null, durationMs: Math.max(0, Math.round(seconds * 1000)) };
  }
  const effectiveFps = fps ?? DEFAULT_FPS;
  const frameCount = framesForGrid(seconds, effectiveFps, mapping.frameGrid);
  return {
    frameCount,
    fps: effectiveFps,
    // 帧数描述的是整段片子的采样数，最后一个时间戳是 frameCount / fps；
    // 模块边界上保持整数毫秒。
    durationMs: Math.max(1, Math.round((frameCount / effectiveFps) * 1000)),
  };
}

/**
 * 把像素尺寸吸附到模型网格，并按面积上限等比缩小。
 *
 * H3 训练尺寸是 768×1344 = 1,032,192 px；要更大的面积会得到分布外 latent，
 * 所以这里保持宽高比、只缩小。宽高非有限正数时抛 `RangeError`。
 */
export function fitDimensions(
  width: number,
  height: number,
  step?: number,
  maxPixels?: number,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError("width and height must be finite positive numbers");
  }
  const grid = step && Number.isInteger(step) && step > 0 ? step : 1;
  let w = Math.max(grid, Math.round(width / grid) * grid);
  let h = Math.max(grid, Math.round(height / grid) * grid);
  const cap = maxPixels && maxPixels > 0 ? maxPixels : Number.POSITIVE_INFINITY;
  if (w * h > cap) {
    const scale = Math.sqrt(cap / (w * h));
    w = Math.max(grid, Math.floor((w * scale) / grid) * grid);
    h = Math.max(grid, Math.floor((h * scale) / grid) * grid);
  }
  if (w * h > cap) {
    // 退化的网格（比如 step=32 配上很小的 cap）仍可能溢出；按长边逐格缩小，
    // 直到落进 cap 或缩到不能再缩。
    while (w * h > cap && (w > grid || h > grid)) {
      if (w >= h) w -= grid;
      else h -= grid;
    }
  }
  return { width: w, height: h };
}

/** LTX 的三档输出配置。 */
export type LtxTierId = "preview" | "master" | "vertical";

/** 一行 LTX 档位配置；来源是 `docs/reference/LTX_TIER_MAPPING.md` 的 JSONL 行。 */
export interface LtxTierConfigRow {
  tier: LtxTierId;
  /** 输出宽度，单位 px，整数。 */
  width: number;
  /** 输出高度，单位 px，整数。 */
  height: number;
  /** 帧数，整数。 */
  frames: number;
  /** 去噪步数。 */
  steps: number;
  /** CFG 引导强度。 */
  guidance: number;
}

/** 校验一行 LTX 档位配置；字段缺失、非正数或非整数都抛错，不猜默认值。 */
function validTierRow(value: unknown): LtxTierConfigRow {
  if (value == null || typeof value !== "object") {
    throw new TypeError("LTX tier row must be an object");
  }
  const row = value as Record<string, unknown>;
  if (row.tier !== "preview" && row.tier !== "master" && row.tier !== "vertical") {
    throw new RangeError("LTX tier must be preview, master or vertical");
  }
  const positiveNumber = (key: "width" | "height" | "frames" | "steps" | "guidance"): number => {
    const value = row[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`LTX tier ${key} must be a positive finite number`);
    }
    return value;
  };
  const width = positiveNumber("width");
  const height = positiveNumber("height");
  const frames = positiveNumber("frames");
  const steps = positiveNumber("steps");
  const guidance = positiveNumber("guidance");
  if (!Number.isInteger(width) || !Number.isInteger(height) || !Number.isInteger(frames)) {
    throw new RangeError("LTX tier dimensions and frames must be integers");
  }
  return {
    tier: row.tier,
    width,
    height,
    frames,
    steps,
    guidance,
  };
}

/** 把文档侧的 JSONL 档位行序列化成存储/传输用的文本；空数组抛 `RangeError`。 */
export function serializeLtxTierConfigRows(rows: readonly LtxTierConfigRow[]): string {
  if (rows.length === 0) throw new RangeError("at least one LTX tier row is required");
  return rows.map((row) => JSON.stringify(validTierRow(row))).join("\n");
}

/** 解析并校验 JSONL 档位行；行不合法时抛错，不静默接受坏配置。 */
export function parseLtxTierConfigRows(text: string): LtxTierConfigRow[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) throw new RangeError("at least one LTX tier row is required");
  return lines.map((line, index) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new SyntaxError(`invalid LTX tier row ${index + 1}: ${String(error)}`);
    }
    return validTierRow(value);
  });
}

/** 是否是 LTX 的 latent 节点（长度兜底只对这些节点生效）。 */
function isLtxDurationFallbackNode(node: ComfyNode): boolean {
  return LTX_DURATION_NODE_TYPES.has(node.class_type);
}

/** 探测结果：映射 + 两个稳定 hash，加上「能不能登记成本地模型」的判定错误。 */
export interface ComfyWorkflowProbe {
  mapping: ComfyWorkflowMapping;
  workflowHash: string;
  mappingHash: string;
  promptStage: ComfyWorkflowMapping["promptStage"];
  supportedModes: ComfyWorkflowMapping["supportedModes"];
  errors: string[];
}

/**
 * 在把一份 graph 登记为本地生产能力之前做体检。探测是纯函数、结果确定；
 * 没有可用输出节点或没有提示词输入的 graph 不能登记，也就不能作为本地模型暴露出去。
 */
export function probeComfyWorkflow(graph: ComfyGraph): ComfyWorkflowProbe {
  const mapping = analyzeComfyWorkflow(graph);
  const errors: string[] = [];
  if (!mapping.outputNodeId) errors.push("output_node_missing");
  if (!mapping.promptPath) errors.push("prompt_input_missing");
  if (mapping.kind === "video" && !mapping.outputNodeId) errors.push("video_output_missing");
  if (mapping.kind === "video" && mapping.dimensionPaths.length === 0) {
    errors.push("video_dimensions_missing");
  }
  return {
    mapping,
    workflowHash: mapping.workflowHash,
    mappingHash: mapping.mappingHash,
    promptStage: mapping.promptStage,
    supportedModes: mapping.supportedModes,
    errors,
  };
}

/**
 * 从 ComfyUI API 格式的 graph 里探测全部注入点，结果只由 graph 内容决定（同输入同输出）。
 *
 * 探测靠节点类型、标题正则和输入边的形状，不写死节点 id（见文件头）。节点按数值 id 升序遍历；
 * 输出节点取 `OUTPUT_PRIORITY` 里最靠前的可用节点；图里有 H3 条件节点时，H3 自己的
 * prompt/length/width/height 覆盖通用探测结果。
 */
export function analyzeComfyWorkflow(graph: ComfyGraph): ComfyWorkflowMapping {
  const ids = Object.keys(graph)
    .filter((id) => graph[id]?.class_type)
    .sort((a, b) => Number(a) - Number(b));

  const imagePaths: string[] = [];
  const editSourcePaths: string[] = [];
  const editMaskPaths: string[] = [];
  const audioPaths: string[] = [];
  const clipPositive: string[] = [];
  const clipNegative: string[] = [];
  const seedPaths: string[] = [];
  const dimensionPaths: { width: string; height: string }[] = [];
  let durationPath: string | undefined;
  let frameLengthPath: string | undefined;
  let ltxDurationFallbackPath: string | undefined;
  let fps: number | undefined;
  let outputNodeId: string | undefined;
  let outputRank = OUTPUT_PRIORITY.length;
  let sawVideoOutput = false;
  let qwenPromptPath: string | undefined;
  let qwenNegativePath: string | undefined;

  for (const id of ids) {
    const node = graph[id];
    if (!node) continue;
    const cls = node.class_type;

    if (cls === "LoadImage") {
      imagePaths.push(`${id}.inputs.image`);
      if (EDIT_SOURCE_TITLE_RE.test(title(node))) editSourcePaths.push(`${id}.inputs.image`);
    } else if (cls === "LoadImageMask") {
      // 透明度通道的蒙版语义与「白 = 编辑」约定不同，不识别（fail-closed）。
      if (EDIT_MASK_COLOR_CHANNELS.has(String(node.inputs.channel))) {
        editMaskPaths.push(`${id}.inputs.image`);
      }
    } else if (/LoadAudio/i.test(cls)) audioPaths.push(`${id}.inputs.audio`);
    else if (cls === "CLIPTextEncode") {
      (NEGATIVE_RE.test(title(node)) ? clipNegative : clipPositive).push(`${id}.inputs.text`);
    } else if (cls === QWEN_IMAGE_TEXT_ENCODE) {
      // 单个节点同时带正负向文本，参考图经它的视觉通道进入，不走 CLIPTextEncode。
      if (typeof node.inputs.prompt === "string") qwenPromptPath ??= `${id}.inputs.prompt`;
      if (typeof node.inputs.negative_prompt === "string") {
        qwenNegativePath ??= `${id}.inputs.negative_prompt`;
      }
    } else if (cls === "INTConstant" || cls === "PrimitiveInt") {
      // 单独一个整数常量，喂秒数/帧数/fps 三者之一；按标题判断属于哪个。
      const t = title(node);
      if (fps === undefined && FPS_RE.test(t)) fps = constValue(node);
      else if (!frameLengthPath && FRAMES_RE.test(t)) frameLengthPath = `${id}.inputs.value`;
      else if (!durationPath && SECONDS_RE.test(t)) durationPath = `${id}.inputs.value`;
    }

    // 像素尺寸：Empty*/Latent 类节点把输出的宽高写成字面量。
    if (/Empty|Latent/i.test(cls)) {
      const w = numericInput(node, "width");
      const h = numericInput(node, "height");
      if (w !== undefined && h !== undefined) {
        dimensionPaths.push({ width: `${id}.inputs.width`, height: `${id}.inputs.height` });
      }
      // 视频 latent 用字面量 `length`（帧数）表达片长。
      if (!frameLengthPath && typeof node.inputs.length === "number") {
        frameLengthPath = `${id}.inputs.length`;
      }
      // 已放置的 LTX workflow 可能把 length 走数学链而不是字面量。白名单兜底只认它的
      // latent 节点；链上已经暴露出具名帧数来源时保留那个来源，提交时才不会把图上的边剪断。
      if (isLtxDurationFallbackNode(node) && "length" in node.inputs) {
        if (!frameLengthPath) frameLengthPath = `${id}.inputs.length`;
        if (!ltxDurationFallbackPath) ltxDurationFallbackPath = frameLengthPath;
      }
    }
    // 内联的 fps/frame_rate widget（CreateVideo、VHS_VideoCombine 等）。
    if (fps === undefined) {
      fps = numericInput(node, "fps") ?? numericInput(node, "frame_rate");
    }

    if ("seed" in node.inputs && typeof node.inputs.seed === "number") {
      seedPaths.push(`${id}.inputs.seed`);
    }
    if ("noise_seed" in node.inputs && typeof node.inputs.noise_seed === "number") {
      seedPaths.push(`${id}.inputs.noise_seed`);
    }

    const rank = OUTPUT_PRIORITY.indexOf(cls);
    const usableOutput = rank !== -1 && outputNodeHasInput(node);
    if (usableOutput && rank < outputRank) {
      outputRank = rank;
      outputNodeId = id;
    }
    if (
      usableOutput &&
      (cls === "SaveVideo" || cls === "CreateVideo" || cls === "VHS_VideoCombine")
    ) {
      sawVideoOutput = true;
    }
  }

  // 明确的「秒数」节点优先于数值 id 顺序；LTX 白名单兜底只在整张图走完之后才用。
  if (!durationPath) durationPath = ltxDurationFallbackPath;

  // MiniMax H3 接管整张图：它自己的条件节点掌握提示词、帧数和像素尺寸，参考输入则是图上的边。
  const h3NodeId = ids.find((id) => {
    const cls = graph[id]?.class_type ?? "";
    return cls === H3_IMAGE_TO_VIDEO || cls === H3_REFERENCE_TO_VIDEO;
  });
  const h3 = h3NodeId ? detectMiniMaxH3(graph, h3NodeId) : undefined;

  if (h3) {
    // H3 节点自己的 length 才是权威——workflow 可能用一条「秒→帧」的数学链喂它，这里刻意绕开。
    if (h3.lengthPath) frameLengthPath = h3.lengthPath;
    if (!durationPath) {
      durationPath = secondsPathForFrameChain(graph, h3.nodeId);
    }
    if (h3.widthPath && h3.heightPath) {
      dimensionPaths.unshift({ width: h3.widthPath, height: h3.heightPath });
    }
    if (fps === undefined) fps = H3_FPS;
    // 这里刻意不置 sawVideoOutput：有 H3 节点只说明「条件由 H3 掌握」，不等于「这张图输出视频」
    // ——首帧 H3 workflow 也可能以 SaveImage 结尾而不是 SaveVideo/CreateVideo。kind 仍然由
    // 上面遍历时探测到的真实输出节点决定。
  }

  // 喂 H3 边的加载节点不是通用参考位：把它们算成 identity_ref 会让模板自带的样图变成必填。
  const h3LoaderIds = new Set(h3?.slots.map((slot) => slot.loader?.nodeId ?? "") ?? []);
  if (h3) {
    for (const id of ids) {
      if (graph[id]?.class_type !== H3_ADD_GUIDE) continue;
      for (const key of ["image", "audio"]) {
        const loader = loaderForInput(graph, id, key, key === "audio" ? "audio" : "image");
        if (loader) h3LoaderIds.add(loader.nodeId);
      }
    }
  }
  const editSourcePath = editSourcePaths[0];
  const editMaskPath = editMaskPaths[0];
  const hasEditPair = editSourcePath !== undefined && editMaskPath !== undefined;
  const genericImagePaths = (
    h3 ? imagePaths.filter((p) => !h3LoaderIds.has(p.split(".")[0] ?? "")) : imagePaths
  ).filter((p) => !(hasEditPair && p === editSourcePath));
  const genericAudioPaths = h3
    ? audioPaths.filter((p) => !h3LoaderIds.has(p.split(".")[0] ?? ""))
    : audioPaths;

  const imageSlots = detectFrameImageSlots(graph, genericImagePaths);
  /**
   * 图能接收哪些模式，只按图上真实存在的位/边判断：没有对应输入的导出不声明该模式，
   * 否则运行时就会声称一个根本接不进去的模式。H3 按任务族分别判断。
   */
  function buildSupportedModes(
    h3: H3Detection | undefined,
    imageSlots: ComfyImageSlot[] | undefined,
    genericImagePaths: string[],
  ): GenerationMode[] {
    if (h3) {
      if (h3.task === "fl2va") {
        const modes: GenerationMode[] = ["text"];
        if (h3.slots.some((slot: ComfyLinkSlot) => slot.role === "first_frame"))
          modes.push("first");
        if (h3.slots.some((slot: ComfyLinkSlot) => slot.role === "last_frame")) modes.push("last");
        if (
          h3.slots.some((slot: ComfyLinkSlot) => slot.role === "first_frame") &&
          h3.slots.some((slot: ComfyLinkSlot) => slot.role === "last_frame")
        ) {
          modes.push("first_last");
        }
        return modes;
      }
      const modes: GenerationMode[] = ["text"];
      if (h3.slots.some((slot: ComfyLinkSlot) => slot.role === "identity_ref"))
        modes.push("reference");
      if (h3.slots.some((slot: ComfyLinkSlot) => slot.role === "motion_video")) {
        modes.push("edit");
        modes.push("extend");
      }
      return modes;
    }
    if (
      imageSlots?.some(
        (slot: ComfyImageSlot) => slot.role === "first_frame" || slot.role === "last_frame",
      )
    ) {
      return ["text", "first", "last", "first_last"];
    }
    if (genericImagePaths.length > 0) {
      return ["text", "reference"];
    }
    return ["text"];
  }

  const supportedModes = buildSupportedModes(h3, imageSlots, genericImagePaths);
  const mapping: Omit<ComfyWorkflowMapping, "workflowHash" | "mappingHash"> = {
    kind: sawVideoOutput ? "video" : "image",
    imagePaths: genericImagePaths,
    ...(imageSlots ? { imageSlots } : {}),
    ...(hasEditPair ? { editSourcePath, editMaskPath } : {}),
    audioPaths: genericAudioPaths,
    promptPath: h3?.promptPath ?? clipPositive[0] ?? qwenPromptPath,
    promptStage: h3 ? "h3_rewrite" : "creative_instruction",
    supportedModes: supportedModes as GenerationMode[],
    // H3 是 CFG 蒸馏模型，没有可填的负向条件输入。
    negativePromptPath: h3 ? undefined : (clipNegative[0] ?? qwenNegativePath),
    durationPath,
    frameLengthPath,
    ...(fps !== undefined ? { fps } : {}),
    dimensionPaths,
    seedPaths,
    outputNodeId,
    referenceChain: detectReferenceChain(graph, genericImagePaths.length),
    ...(h3
      ? {
          linkSlots: h3.slots,
          frameGrid: H3_FRAME_GRID,
          dimensionStep: H3_DIMENSION_STEP,
          maxPixels: H3_MAX_PIXELS,
          generatesAudio: true,
          h3Task: h3.task,
        }
      : {}),
  };
  const workflowHash = defaultStableHash(stableJson(graph));
  const mappingHash = defaultStableHash(stableJson(mapping));
  return { ...mapping, workflowHash, mappingHash };
}

/**
 * MiniMax H3 的参考/关键帧输入是 IMAGE/AUDIO 类型，所以值一定是一条边而不是文件名。
 * 找到已经接在该输入上的加载节点（帧用 LoadImage，声音/片段用 LoadAudio/VHS_LoadVideo），
 * 让引擎复用而不是再插一个重复节点。
 */
function loaderForInput(
  graph: ComfyGraph,
  nodeId: string,
  inputKey: string,
  kind: "image" | "video" | "audio",
): { nodeId: string; widgetKey: string } | undefined {
  const start = linkTarget(graph[nodeId]?.inputs[inputKey]);
  if (!start) return undefined;
  const wanted =
    kind === "audio" ? /^LoadAudio/i : kind === "video" ? /^(?:VHS_)?LoadVideo/i : /^LoadImage$/i;
  const widgetKey = kind === "audio" ? "audio" : kind === "video" ? "video" : "image";
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || seen.has(id) || !graph[id]) continue;
    seen.add(id);
    if (wanted.test(graph[id]?.class_type ?? "")) return { nodeId: id, widgetKey };
    for (const v of Object.values(graph[id]?.inputs ?? {})) {
      const t = linkTarget(v);
      if (t) stack.push(t);
    }
  }
  return undefined;
}

/**
 * 建一个边槽，并带上图上已经接给它的加载节点（引擎复用它，不重复插节点）。
 * 槽一律是非必填（`required: false`）：H3 的每组参考都可选。
 */
function linkSlot(
  graph: ComfyGraph,
  base: Omit<ComfyLinkSlot, "required" | "loader">,
): ComfyLinkSlot {
  const inputKey = base.path.split(".inputs.")[1] ?? "";
  const nodeId = base.path.split(".")[0] ?? "";
  const loader = inputKey ? loaderForInput(graph, nodeId, inputKey, base.kind) : undefined;
  return { ...base, required: false, ...(loader ? { loader } : {}) };
}

/** 从 H3 条件节点读出的一份探测结果；`slots` 是该节点接受的全部参考/关键帧边。 */
interface H3Detection {
  nodeId: string;
  task: "fl2va" | "ref2va";
  promptPath?: string;
  widthPath?: string;
  heightPath?: string;
  lengthPath?: string;
  slots: ComfyLinkSlot[];
}

/**
 * 读一个 MiniMax H3 条件节点：prompt widget、帧数、像素尺寸，以及它接受的所有关键帧/参考边。
 * 参考组是 ComfyUI 的 `Autogrow` 输入，会展开成 `<组>.<前缀><序号>`；这里按模型公布的容量
 * 全量暴露（9 图 / 3 片段 / 3 音频），因为每一项都是可选的，引擎只会填实际给了的。
 */
function detectMiniMaxH3(graph: ComfyGraph, nodeId: string): H3Detection {
  const node = graph[nodeId];
  const inputs = node?.inputs ?? {};
  const task = node?.class_type === H3_REFERENCE_TO_VIDEO ? "ref2va" : "fl2va";
  const slots: ComfyLinkSlot[] = [];

  if (task === "fl2va") {
    // 输入边就是能力证据。导出里没有对应槽位就不要声明首帧/尾帧模式，
    // 否则运行时会出现「声称支持、却接不进这张图」的模式。
    for (const [key, role] of [
      ["first_frame", "first_frame"],
      ["last_frame", "last_frame"],
    ] as const) {
      if (!(key in inputs)) continue;
      slots.push(
        linkSlot(graph, { path: `${nodeId}.inputs.${key}`, field: key, role, kind: "image" }),
      );
    }
  } else {
    for (const g of H3_AUTOGROW_GROUPS) {
      // 键的形状从导出里实际有的名字学（`ref_images.ref_image_0`，或拍平的 `ref_image_0`），
      // 再用同一个形状把模型容量铺满。
      const sample = Object.keys(inputs).find((key) => g.re.test(key));
      if (!sample) continue;
      const prefix = sample.replace(/\d+$/, "");
      for (let i = 0; i < g.max; i += 1) {
        const key = `${prefix}${i}`;
        slots.push(
          linkSlot(graph, {
            path: `${nodeId}.inputs.${key}`,
            field: key,
            role: g.role,
            kind: g.kind,
          }),
        );
      }
    }
  }

  // studio 口型模板把配音音轨挂在 AddGuide 的 `audio` 输入上（LoadAudio → AddGuide）：
  // 它是引擎要接的边而不是模板自带的样音，所以按 audio_follow 边槽暴露，注入端没给值时会删边。
  let audioGuideIndex = 0;
  for (const id of Object.keys(graph)) {
    const node = graph[id];
    if (node?.class_type !== H3_ADD_GUIDE || !("audio" in (node.inputs ?? {}))) continue;
    slots.push(
      linkSlot(graph, {
        path: `${id}.inputs.audio`,
        field: `audio_guide_${audioGuideIndex}`,
        role: "audio_follow",
        kind: "audio",
      }),
    );
    audioGuideIndex += 1;
  }

  // 作者留在节点上的字面量 widget 就地写；由 primitive 节点喂的 widget 写到上游源节点，
  // 这样图的其他部分（预览文本、下游 switch 节点）也保持一致。两种写法最终值都能落到
  // H3 节点上，因为这些输入既接受字面量也接受边。
  const isOfKind = (value: unknown, kind: "string" | "number"): boolean =>
    kind === "string" ? typeof value === "string" : typeof value === "number";
  const scalarPath = (key: "prompt" | "width" | "height", kind: "string" | "number") => {
    if (!(key in inputs)) return undefined;
    const raw = inputs[key];
    if (isOfKind(raw, kind)) return `${nodeId}.inputs.${key}`;
    const up = linkTarget(raw);
    if (up && isOfKind(graph[up]?.inputs?.value, kind)) return `${up}.inputs.value`;
    return `${nodeId}.inputs.${key}`;
  };

  return {
    nodeId,
    task,
    ...{ promptPath: scalarPath("prompt", "string") },
    ...{ widthPath: scalarPath("width", "number") },
    ...{ heightPath: scalarPath("height", "number") },
    ...("length" in inputs ? { lengthPath: `${nodeId}.inputs.length` } : {}),
    slots,
  };
}

/**
 * 当 H3 的 `length` 输入由一条「秒→帧」数学链喂时，找出链上的秒数节点。把秒数写在那里，
 * 能让图自己的算术保持一致——即便引擎同时也会写吸附后的帧数。
 */
function secondsPathForFrameChain(graph: ComfyGraph, nodeId: string): string | undefined {
  const target = linkTarget(graph[nodeId]?.inputs.length);
  if (!target) return undefined;
  if (!SEC_TO_FRAME_CLASSES.has(graph[target]?.class_type ?? "")) return undefined;
  for (const [key, value] of Object.entries(graph[target]?.inputs ?? {})) {
    if (typeof value === "number" && value > 0 && value <= 60) {
      return `${target}.inputs.${key}`;
    }
    const up = linkTarget(value);
    if (up && typeof graph[up]?.inputs?.value === "number") return `${up}.inputs.value`;
  }
  return undefined;
}

/** 标题像「首帧」的图片位。 */
const FIRST_FRAME_TITLE_RE = /first|start|begin|首帧|起始/i;
/** 标题像「尾帧」的图片位。 */
const LAST_FRAME_TITLE_RE = /last|end|final|尾帧|结束/i;

/**
 * 靠标题识别带角色语义的首帧/尾帧 workflow，不依赖节点 id。只有首帧和尾帧同时认出来才算数：
 * 部分命中会被拒，让普通的多图 workflow 保持「每个槽都要填」的既有契约，而不是被启发式改型。
 */
function detectFrameImageSlots(
  graph: ComfyGraph,
  imagePaths: readonly string[],
): ComfyImageSlot[] | undefined {
  const slots = imagePaths.map((path, index) => {
    const nodeId = path.split(".")[0] ?? "";
    const title = graph[nodeId]?._meta?.title ?? "";
    const role = FIRST_FRAME_TITLE_RE.test(title)
      ? "first_frame"
      : LAST_FRAME_TITLE_RE.test(title)
        ? "last_frame"
        : "identity_ref";
    return {
      path,
      field: `comfy_image_${index}`,
      role,
      required: role === "first_frame",
    } satisfies ComfyImageSlot;
  });
  const hasFirst = slots.some((slot) => slot.role === "first_frame");
  const hasLast = slots.some((slot) => slot.role === "last_frame");
  return hasFirst && hasLast ? slots : undefined;
}

/** 采样器类节点；ReferenceLatent 梯子必须挂在其 positive/negative 上。 */
const SAMPLER_CLASSES = ["KSampler", "KSamplerAdvanced", "SamplerCustom", "SamplerCustomAdvanced"];
/** 图片加载节点类名；`easy loadImageBase64` 收的是 base64 而不是文件名。 */
const IMAGE_LOADER_CLASSES = ["LoadImage", "easy loadImageBase64"];

/** 图上的边形如 `[nodeId, slot]`，取源节点 id；不是边时返回 undefined。 */
function linkTarget(value: unknown): string | undefined {
  return Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;
}

/**
 * 从 `startId` 沿 conditioning 往回走，一路收下 ReferenceLatent 的各级，直到基础 CLIPTextEncode。
 * 返回按张数排好的一串：下标 0 = 基础级（没有图），下标 k = 用 k 张参考图时接给采样器的端点。
 */
function conditioningLadder(graph: ComfyGraph, startId: string | undefined): string[] {
  const rungs: string[] = [];
  const seen = new Set<string>();
  let cur = startId;
  while (cur && graph[cur] && !seen.has(cur)) {
    seen.add(cur);
    rungs.push(cur);
    if (graph[cur]?.class_type !== "ReferenceLatent") break;
    cur = linkTarget(graph[cur]?.inputs.conditioning);
  }
  return rungs.reverse();
}

/** 从某个 ReferenceLatent 的 latent 输入往回找喂它的图片加载节点。 */
function loaderForRung(graph: ComfyGraph, rungId: string): string | undefined {
  const start = linkTarget(graph[rungId]?.inputs.latent);
  if (!start) return undefined;
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || seen.has(id) || !graph[id]) continue;
    seen.add(id);
    if (IMAGE_LOADER_CLASSES.includes(graph[id]?.class_type ?? "")) return id;
    for (const v of Object.values(graph[id]?.inputs ?? {})) {
      const t = linkTarget(v);
      if (t) stack.push(t);
    }
  }
  return undefined;
}

/**
 * 识别加性的 ReferenceLatent 梯子（见 `ComfyReferenceChain`）。正向与负向链、图片加载节点、
 * 容量三者必须完全对得上，否则返回 undefined——没有梯子的普通 LoadImage workflow 就走
 * 「逐槽填满」那条路。
 */
function detectReferenceChain(
  graph: ComfyGraph,
  capacity: number,
): ComfyReferenceChain | undefined {
  if (capacity === 0) return undefined;
  const samplerNodeId = Object.keys(graph)
    .filter((id) => SAMPLER_CLASSES.includes(graph[id]?.class_type ?? ""))
    .find((id) => {
      const inp = graph[id]?.inputs ?? {};
      return linkTarget(inp.positive) && linkTarget(inp.negative);
    });
  if (!samplerNodeId) return undefined;

  const sampler = graph[samplerNodeId];
  if (!sampler) return undefined;
  const positiveByCount = conditioningLadder(graph, linkTarget(sampler.inputs.positive));
  const negativeByCount = conditioningLadder(graph, linkTarget(sampler.inputs.negative));

  // 每条链都比基础级多恰好 `capacity` 级，且正负链等深。
  if (positiveByCount.length !== capacity + 1) return undefined;
  if (negativeByCount.length !== capacity + 1) return undefined;

  const imageLoaders: string[] = [];
  for (let k = 1; k <= capacity; k += 1) {
    const loader = loaderForRung(graph, positiveByCount[k] ?? "");
    if (!loader) return undefined;
    imageLoaders.push(loader);
  }

  return {
    samplerNodeId,
    positiveKey: "positive",
    negativeKey: "negative",
    positiveByCount,
    negativeByCount,
    imageLoaders,
  };
}

/**
 * 删掉所有从输出节点沿边不可达的节点。原地修改传入的 graph——调用方只在提交副本上调用它。
 */
function pruneUnreachable(graph: ComfyGraph, outputNodeId?: string): void {
  if (!outputNodeId || !graph[outputNodeId]) return;
  const keep = new Set<string>();
  const stack = [outputNodeId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || keep.has(id) || !graph[id]) continue;
    keep.add(id);
    for (const v of Object.values(graph[id]?.inputs ?? {})) {
      const t = linkTarget(v);
      if (t) stack.push(t);
    }
  }
  for (const id of Object.keys(graph)) if (!keep.has(id)) delete graph[id];
}

/**
 * 一份 ComfyUI workflow 的输入契约。容量 = LoadImage 数量。
 *
 * 最小张数取决于拓扑：ReferenceLatent 梯子图能退化成 text→image，所以参考图可选（min 0）；
 * 普通 LoadImage 图一个槽都不能少——每个 LoadImage 都喂着输出，少文件 ComfyUI 直接拒收——
 * 所以全部必填（min = capacity），提前给出清楚的原因，而不是等一个裸 400。
 * H3 的边槽按角色与类型分别计数；`audio` 只在图上真出声（H3）时为 true。
 */
export function inputContractFromComfy(mapping: ComfyWorkflowMapping): InputContract {
  const capacity = mapping.imagePaths.length;
  const adaptable = mapping.referenceChain !== undefined;
  const audioCapacity = mapping.audioPaths.length;
  const linkSlots = mapping.linkSlots ?? [];
  /** H3 节点上某个（role, kind）的物理槽数 */
  const countOf = (role: string, kind?: string): number =>
    linkSlots.filter((s) => s.role === role && (kind === undefined || s.kind === kind)).length;
  // H3 的参考图槽既收身份素材也收风格素材——两者落在同一批 ref_image_N 槽里，
  // 按这个顺序往后排，上限是真实容量。
  const refImageCapacity = countOf("identity_ref", "image");
  const motionCapacity = countOf("motion_video");
  const linkAudioCapacity = countOf("audio_follow");
  return InputContractSchema.parse({
    kind: mapping.kind,
    // H3 在同一次前向里自己出声——没有单独的音频请求，也没有开关可切。
    audio: mapping.generatesAudio === true,
    // 只有图里真有负向 CLIP 节点才暴露负向槽，让投影层把抑制词转给 runComfyJob。
    scalarFields: mapping.negativePromptPath ? { negative: "negative" } : {},
    slots: [
      // ── MiniMax H3 边输入 ──
      ...(countOf("first_frame") > 0
        ? [
            {
              role: "first_frame",
              required: false,
              min: 0,
              max: countOf("first_frame"),
              field: "first_frame",
              as: "url",
            },
          ]
        : []),
      ...(countOf("last_frame") > 0
        ? [
            {
              role: "last_frame",
              required: false,
              min: 0,
              max: countOf("last_frame"),
              field: "last_frame",
              as: "url",
            },
          ]
        : []),
      ...(refImageCapacity > 0
        ? [
            {
              role: "identity_ref",
              required: false,
              min: 0,
              max: refImageCapacity,
              field: "images",
              as: "url_array",
            },
            {
              role: "style_ref",
              required: false,
              min: 0,
              max: refImageCapacity,
              field: "style_images",
              as: "url_array",
            },
          ]
        : []),
      ...(motionCapacity > 0
        ? [
            {
              role: "motion_video",
              required: false,
              min: 0,
              max: motionCapacity,
              field: "motion_videos",
              as: "url_array",
            },
          ]
        : []),
      ...(linkAudioCapacity > 0
        ? [
            {
              role: "audio_follow",
              required: false,
              min: 0,
              max: linkAudioCapacity,
              field: "audio",
              as: "url_array",
            },
          ]
        : []),
      // ── 蒙版编辑：两个槽位同时存在才产出，字段名与 `inputContractFromModel` 一致 ──
      ...(mapping.editSourcePath && mapping.editMaskPath
        ? [
            { role: "edit_source", required: true, min: 1, max: 1, field: "image", as: "url" },
            { role: "edit_mask", required: true, min: 1, max: 1, field: "mask", as: "url" },
          ]
        : []),
      // ── 经典的 LoadImage / LoadAudio workflow ──
      ...(mapping.imageSlots
        ? mapping.imageSlots.map((slot) => ({
            role: slot.role,
            required: slot.required,
            min: slot.required ? 1 : 0,
            max: 1,
            field: slot.field,
            as: "url",
          }))
        : capacity > 0
          ? [
              {
                role: "identity_ref",
                required: !adaptable,
                min: adaptable ? 0 : capacity,
                max: capacity,
                field: "images",
                as: "url_array",
              },
            ]
          : []),
      // 音频驱动（lipsync）是可选的、由引擎决定：只有请求真给了片段才发，而不是强制开关。
      // H3 图上 `audio` 字段已经被 omni 参考音轨占用，所以经典槽让位改成 `driving_audio`。
      ...(audioCapacity > 0
        ? [
            {
              role: "audio_follow",
              required: false,
              min: 0,
              max: audioCapacity,
              field: linkAudioCapacity > 0 ? "driving_audio" : "audio",
              as: "url_array",
            },
          ]
        : []),
    ],
  });
}

/**
 * 在图副本上按点号路径（`10.inputs.image`）写一个节点输入。
 * 路径中间任一段不是对象就静默返回——图来自外部 JSON，不能假定结构。
 */
export function setByPath(graph: ComfyGraph, path: string, value: unknown): void {
  const keys = path.split(".");
  let cursor: Record<string, unknown> = graph as unknown as Record<string, unknown>;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const key = keys[i];
    if (key === undefined) return;
    const next = cursor[key];
    if (next == null || typeof next !== "object") return;
    cursor = next as Record<string, unknown>;
  }
  const last = keys[keys.length - 1];
  if (last !== undefined) cursor[last] = value;
}

/** H3 加载器的权重要求精度；`default` 表示沿用 workflow 自己的值。 */
export type H3WeightDType = "default" | "fp8_e4m3fn" | "fp8_e4m3fn_fast" | "fp8_e5m2";

/** 传给 `applyWorkflowInputs` 的一组值，全部可选；没给的字段按各注入点的语义处理。 */
export interface ComfyInjectValues {
  prompt?: string;
  /** 抑制词，写给图上的负向 CLIP 节点（图里没有该节点时忽略）。 */
  negativePrompt?: string;
  /** 已上传到 ComfyUI 的文件名，按参考顺序排列。 */
  imageNames?: string[];
  /** 音频驱动（lipsync）workflow 的驱动片段文件名，同样已上传。 */
  audioNames?: string[];
  /**
   * 按 MiniMax H3 边槽字段给的已上传文件名。这些是图上的边（会复用或新插一个加载节点），
   * 不是 widget 值。字段名：first_frame、last_frame、ref_images…、ref_audios…。
   */
  linkValues?: Record<string, string[]>;
  /** 片段时长，单位秒；写给「秒数」节点，并按帧数写给 length 节点。 */
  durationSec?: number;
  /** 部署侧选择的 H3 加载精度；不传就保留 workflow 的值。 */
  h3WeightDType?: H3WeightDType;
  /** 输出像素宽高，由项目画幅 + 分辨率算出，单位 px。 */
  width?: number;
  height?: number;
  /** 写给所有采样器 seed 输入的随机种子；调用方固定它以保证重放可复现。 */
  seed?: number;
  /** D-005 帧率策略：`24fps` 强制帧率换算与 fps widget 都用 24；`provider_native` 保留 workflow 的值。 */
  frameRatePolicy?: "provider_native" | "24fps";
  /**
   * 本次提交的唯一后缀，追加到每个输出保存节点（SaveImage / SaveVideo 等）的 `filename_prefix`。
   * 多后端网关上不同提交若写同名文件，`/view` 会互相覆盖，结果就串到别的任务上；
   * 只改提交副本，不改 workflow 文件。缺省时每次调用自动生成一个随机后缀（每次提交都唯一，
   * 不需要调用方记得传）；传入值用于需要可复现文件名的场合，传空串关闭注入。
   * 非 `[A-Za-z0-9_-]` 的字符会被去掉，清空后等于不注入。
   */
  outputSuffix?: string;
}

/** 带 `filename_prefix` 的输出保存节点类别。 */
const OUTPUT_SAVE_CLASSES = new Set(["SaveImage", "SaveVideo", "VHS_VideoCombine", "SaveAudio"]);

/** 给副本图里所有输出保存节点的字符串前缀追加 `_<suffix>`；连线形态的前缀（来自别的节点）不动。 */
function suffixOutputFilenamePrefixes(graph: ComfyGraph, suffix: string): void {
  const safe = suffix.replace(/[^A-Za-z0-9_-]/g, "");
  if (!safe) return;
  for (const node of Object.values(graph)) {
    if (!OUTPUT_SAVE_CLASSES.has(node.class_type)) continue;
    const current = node.inputs.filename_prefix;
    if (typeof current === "string") node.inputs.filename_prefix = `${current}_${safe}`;
    else if (current === undefined || current === null) {
      node.inputs.filename_prefix = `ComfyUI_${safe}`;
    }
  }
}

/** widget 值是否缺失（缺省、null 或空串）；H3 默认值补齐只处理这些位置。 */
function isMissingWorkflowInput(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/**
 * 某些 ComfyUI 版本导出的 H3 API JSON 会漏掉服务端节点 schema 要求的 widget 值。入队前只补
 * 确定性的 H3 默认值；用户给的提示词、帧数、尺寸和时长仍归正常注入流程所有。
 */
function fillH3WidgetDefaults(
  graph: ComfyGraph,
  mapping: ComfyWorkflowMapping,
  h3WeightDType?: H3WeightDType,
): void {
  if (!mapping.h3Task) return;

  for (const node of Object.values(graph)) {
    const inputs = node.inputs;
    // H3 的文本编码器 type 要写 minimax；其余情况按 stable_diffusion 兜底。
    if (node.class_type === "CLIPLoader" && isMissingWorkflowInput(inputs.type)) {
      const clipName = typeof inputs.clip_name === "string" ? inputs.clip_name : "";
      inputs.type = /minimax_h3/i.test(clipName) ? "minimax" : "stable_diffusion";
    }
    if (node.class_type === "UNETLoader") {
      // 部署指定了精度就覆盖（原来的值是 default 也可以覆盖），否则至少补一个 default。
      if (
        h3WeightDType &&
        (isMissingWorkflowInput(inputs.weight_dtype) || inputs.weight_dtype === "default")
      ) {
        inputs.weight_dtype = h3WeightDType;
      } else if (isMissingWorkflowInput(inputs.weight_dtype)) {
        inputs.weight_dtype = "default";
      }
    }
    // 配置 A 用 res_multistep 采样器；缺失会让节点 schema 校验不过。
    if (node.class_type === "KSamplerSelect" && isMissingWorkflowInput(inputs.sampler_name)) {
      inputs.sampler_name = "res_multistep";
    }
    // scheduler=simple、denoise=1（全量去噪）是配置 A 的固定搭配。
    if (node.class_type === "BasicScheduler") {
      if (isMissingWorkflowInput(inputs.scheduler)) inputs.scheduler = "simple";
      if (isMissingWorkflowInput(inputs.denoise)) inputs.denoise = 1;
    }
    // 输出帧率取探测值，探测不到就按 24。
    if (node.class_type === "CreateVideo" && isMissingWorkflowInput(inputs.fps)) {
      inputs.fps = mapping.fps ?? 24;
    }
    // auto 让 ComfyUI 自己按容器挑编码参数。
    if (node.class_type === "SaveVideo" && isMissingWorkflowInput(inputs.format)) {
      inputs.format = "auto";
    }
  }

  const primitiveClasses = new Set(["PrimitiveBoolean", "PrimitiveFloat", "PrimitiveInt"]);
  for (const node of Object.values(graph)) {
    if (node.class_type !== "ComfySwitchNode") continue;
    // switch 的两个分支里若有一个常量已有值，就把空的那个补成同值，避免提交时空值让分支节点报错。
    const branchIds = ["on_false", "on_true"]
      .map((key) => linkTarget(node.inputs[key]))
      .filter((id): id is string => Boolean(id));
    const sourceValue = branchIds
      .map((id) => graph[id]?.inputs.value)
      .find((value) => !isMissingWorkflowInput(value));
    if (sourceValue === undefined) continue;
    for (const id of branchIds) {
      const branch = graph[id];
      if (
        branch &&
        primitiveClasses.has(branch.class_type) &&
        isMissingWorkflowInput(branch.inputs.value)
      ) {
        branch.inputs.value = sourceValue;
      }
    }
  }

  // 其余空 primitive 值给最小可用默认：布尔 false、数值 1。
  for (const node of Object.values(graph)) {
    if (!primitiveClasses.has(node.class_type) || !isMissingWorkflowInput(node.inputs.value)) {
      continue;
    }
    node.inputs.value =
      node.class_type === "PrimitiveBoolean" ? false : node.class_type === "PrimitiveFloat" ? 1 : 1;
  }
}

/**
 * 生成一份可提交的图副本，把引擎的值写进探测出的注入点。图片必须已经上传（传文件名，不是路径）；
 * 原图不会被改动（先 `structuredClone`）。
 *
 * 没提供的参考位会被清空（经典路径写空串、H3 边断开），不会保留模板 workflow 里的示例文件名；
 * 必需的参考位缺失由投影层提前拦下，不依赖 ComfyUI 返回 400。
 */
export function applyWorkflowInputs(
  graph: ComfyGraph,
  mapping: ComfyWorkflowMapping,
  values: ComfyInjectValues,
): ComfyGraph {
  const clone = structuredClone(graph);
  fillH3WidgetDefaults(clone, mapping, values.h3WeightDType);
  if (values.prompt && mapping.promptPath) setByPath(clone, mapping.promptPath, values.prompt);
  if (values.negativePrompt && mapping.negativePromptPath) {
    setByPath(clone, mapping.negativePromptPath, values.negativePrompt);
  }

  // MiniMax H3 的参考/关键帧边先写，再走经典路径：H3 图绝不能继承模板自带的样图。
  const linkValues = values.linkValues ?? {};
  for (const slot of mapping.linkSlots ?? []) {
    const supplied = linkValues[slot.field] ?? [];
    const name = supplied[0];
    if (!name) {
      // 断开这个槽：留着的边会把 workflow 作者的示例图/音轨注进用户的生成里。
      deleteInput(clone, slot.path);
      continue;
    }
    wireLinkSlot(clone, slot, name);
  }

  const names = values.imageNames ?? [];
  const chain = mapping.referenceChain;
  if (chain) {
    // 自适应梯子：按实际给的张数把采样器接到对应那一级，只填这几个加载节点，丢掉没用到的组——
    // 一张 3 参考图的 workflow 就能当 text→image（0 张）、单参、双参或三参跑。
    const n = Math.min(names.length, chain.imageLoaders.length);
    setByPath(clone, `${chain.samplerNodeId}.inputs.${chain.positiveKey}`, [
      chain.positiveByCount[n],
      0,
    ]);
    setByPath(clone, `${chain.samplerNodeId}.inputs.${chain.negativeKey}`, [
      chain.negativeByCount[n],
      0,
    ]);
    for (let i = 0; i < n; i += 1) {
      const node = clone[chain.imageLoaders[i] ?? ""];
      const name = names[i];
      if (!node || !name) continue;
      if (node.class_type === "easy loadImageBase64") node.inputs.base64_data = name;
      else node.inputs.image = name;
    }
  } else {
    for (let i = 0; i < mapping.imagePaths.length; i += 1) {
      const path = mapping.imagePaths[i];
      const name = names[i];
      // 提交副本里不留模板的示例文件名。投影层会拦下缺必填槽的请求；这道防线另外保证
      // 直接调用者不会误把示例素材提交出去。
      if (path) setByPath(clone, path, name ?? "");
    }
  }

  // 音频驱动（lipsync）：把上传的驱动片段写进 LoadAudio 节点。
  const audioNames = values.audioNames ?? [];
  for (let i = 0; i < audioNames.length; i += 1) {
    const path = mapping.audioPaths[i];
    const name = audioNames[i];
    if (path && name) setByPath(clone, path, name);
  }

  // 像素尺寸：用项目换算出的宽高覆盖示例 workflow 的占位值（写每个 Empty/Latent 节点），
  // 吸附到模型网格（H3: 32）并缩到它的训练像素面积以内。
  if (values.width !== undefined && values.height !== undefined) {
    const { width, height } = fitDimensions(
      values.width,
      values.height,
      mapping.dimensionStep,
      mapping.maxPixels,
    );
    for (const dim of mapping.dimensionPaths) {
      setByPath(clone, dim.width, width);
      setByPath(clone, dim.height, height);
    }
  }

  // 时长：原样写给「秒数」节点，另外按 workflow 自己的 fps 换算成帧数写给 length 节点。
  // 一张图可能只暴露其中一个、两个都有、或都没有。D-005：`24fps` 策略让帧数换算固定用 24；
  // `provider_native` 保留 workflow 声明的值不动。
  const effectiveFps = values.frameRatePolicy === "24fps" ? 24 : (mapping.fps ?? DEFAULT_FPS);
  if (values.durationSec !== undefined) {
    if (mapping.durationPath) setByPath(clone, mapping.durationPath, values.durationSec);
    if (mapping.frameLengthPath) {
      setByPath(
        clone,
        mapping.frameLengthPath,
        framesForGrid(values.durationSec, effectiveFps, mapping.frameGrid),
      );
    }
  }
  if (values.seed !== undefined) {
    for (const path of mapping.seedPaths) setByPath(clone, path, values.seed);
  }
  // D-005：`24fps` 还会把 workflow 的 fps widget 一起钉到 24，让成片声明的帧率与帧数换算一致；
  // provider_native 不动它。
  if (values.frameRatePolicy === "24fps") {
    for (const node of Object.values(clone)) {
      if (
        node.class_type === "CreateVideo" &&
        (isMissingWorkflowInput(node.inputs.fps) || typeof node.inputs.fps === "number")
      ) {
        node.inputs.fps = 24;
      }
    }
  }
  suffixOutputFilenamePrefixes(
    clone,
    values.outputSuffix ?? globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16),
  );
  // 最后再剪枝：保留采样器（连同它的 seed），删掉已孤立的参考组——与外部参考厂商
  // 构造出来的最小图一致。
  if (chain || mapping.linkSlots?.length) pruneUnreachable(clone, mapping.outputNodeId);
  return clone;
}

/** 视频文件扩展名；匹配前调用方会先剥掉查询串与锚点，`data:video/` 另判。 */
const VIDEO_FILE_RE = /\.(mp4|mov|webm|mkv|avi|m4v|gif)$/i;

/**
 * 把一个 H3 边输入指向已上传的文件。图里已有的加载节点类名合适就复用它，否则新插一个
 * LoadImage/LoadAudio。参考视频槽只在图上已经有能放视频的加载节点时才填——绝不去赌用户
 * 装了某个第三方视频加载节点包。
 */
function wireLinkSlot(clone: ComfyGraph, slot: ComfyLinkSlot, name: string): void {
  const existing = slot.loader ? clone[slot.loader.nodeId] : undefined;
  // 以 workflow 声明的槽类型为准。对签名 URL 或不透明对象 URL 来说扩展名不可靠，
  // 绝不能让视频边被当成图片加载节点（反之亦然）。
  if (slot.kind === "video") {
    if (existing && "video" in (existing.inputs ?? {})) {
      existing.inputs.video = name;
      writeInput(clone, slot.path, [slot.loader?.nodeId, 0]);
    } else {
      deleteInput(clone, slot.path);
    }
    return;
  }

  const mediaPath = name.split(/[?#]/, 1)[0] ?? name;
  const isVideoFile = VIDEO_FILE_RE.test(mediaPath) || /^data:video\//i.test(name);
  if (isVideoFile) {
    // 图片/音频槽不能安全地吃视频载荷：断开这个输入，让调用方自己去报「必填槽缺失」。
    deleteInput(clone, slot.path);
    return;
  }

  const widgetKey = slot.kind === "audio" ? "audio" : "image";
  const wantedClass = slot.kind === "audio" ? "LoadAudio" : "LoadImage";
  if (existing && existing.class_type === wantedClass) {
    existing.inputs[widgetKey] = name;
    writeInput(clone, slot.path, [slot.loader?.nodeId, 0]);
    return;
  }
  const id = nextNodeId(clone);
  clone[id] = {
    class_type: wantedClass,
    inputs: { [widgetKey]: name },
    _meta: { title: `Muvka ${slot.role} input` },
  };
  writeInput(clone, slot.path, [id, 0]);
}

/**
 * 按路径写一个节点输入。`.inputs.` 之后的部分是**一整个**扁平键：ComfyUI 的 API 格式把
 * MiniMax H3 的 autogrow 参考存成 `"ref_images.ref_image_0"`，不是嵌套对象。
 */
function writeInput(graph: ComfyGraph, path: string, value: unknown): void {
  const nodeId = path.slice(0, path.indexOf(".inputs."));
  const key = path.slice(path.indexOf(".inputs.") + ".inputs.".length);
  const node = nodeId && key ? graph[nodeId] : undefined;
  if (!node) return;
  node.inputs[key] = value;
}

/** 按路径删掉一个节点输入（扁平键，见 {@link writeInput}）。 */
function deleteInput(graph: ComfyGraph, path: string): void {
  const at = path.indexOf(".inputs.");
  if (at === -1) return;
  const nodeId = path.slice(0, at);
  const key = path.slice(at + ".inputs.".length);
  if (!nodeId || !key) return;
  const inputs = graph[nodeId]?.inputs;
  if (inputs) delete inputs[key];
}

/** 取一个比图里所有数字 id 都大的可用节点 id。 */
function nextNodeId(graph: ComfyGraph): string {
  let max = 0;
  for (const key of Object.keys(graph)) {
    const n = Number(key);
    if (Number.isInteger(n) && n > max) max = n;
  }
  return String(max + 1);
}

/** `/history/{promptId}` 里一个输出文件的引用：文件名 + 子目录 + 存储类型。 */
export interface ComfyOutputRef {
  filename: string;
  subfolder: string;
  type: string;
}

/**
 * 带原生音轨标志的输出引用。H3 与 Seedance 一次生成就出视频+音频；
 * 经典 ComfyUI 视频 workflow 只出视频。
 */
export interface ComfyOutputWithAudio extends ComfyOutputRef {
  /** 输出节点里含音轨时为 true（CreateVideo.audio、LTXVAudioVAEDecode，或带 `audio` 输出键的节点）。 */
  hasNativeAudio: boolean;
}

/**
 * 检查一条 history 输出里有没有音频引用——用来判断这次生成是否在视频之外还出了原生音频。
 */
function hasAudioOutput(nodeOut: unknown): boolean {
  if (nodeOut == null || typeof nodeOut !== "object") return false;
  const arr = (nodeOut as Record<string, unknown>).audio;
  return Array.isArray(arr) && arr.length > 0;
}

/**
 * 从 `/history/{promptId}` 响应里取结果文件引用。优先看探测出的输出节点，取不到就在任何带媒体输出的
 * 节点里兜底；返回的引用还带「有没有原生音轨」。没有结果时返回 undefined（任务仍在跑或 history 为空）。
 */
export function extractComfyOutput(
  history: unknown,
  promptId: string,
  outputNodeId?: string,
): ComfyOutputWithAudio | undefined {
  if (history == null || typeof history !== "object") return undefined;
  const entry = (history as Record<string, unknown>)[promptId];
  const outputs = (entry as Record<string, unknown> | undefined)?.outputs;
  if (outputs == null || typeof outputs !== "object") return undefined;
  const nodes = outputs as Record<string, unknown>;

  const pickFrom = (nodeOut: unknown): ComfyOutputWithAudio | undefined => {
    if (nodeOut == null || typeof nodeOut !== "object") return undefined;
    const hasNativeAudio = hasAudioOutput(nodeOut);
    for (const key of ["videos", "gifs", "images", "audio"]) {
      const arr = (nodeOut as Record<string, unknown>)[key];
      const first = Array.isArray(arr) ? arr[0] : undefined;
      if (first && typeof first === "object" && "filename" in first) {
        const ref = first as Record<string, unknown>;
        return {
          filename: String(ref.filename ?? ""),
          subfolder: String(ref.subfolder ?? ""),
          type: String(ref.type ?? "output"),
          hasNativeAudio,
        };
      }
    }
    return undefined;
  };

  if (outputNodeId && nodes[outputNodeId]) {
    const hit = pickFrom(nodes[outputNodeId]);
    if (hit) return hit;
  }
  for (const nodeOut of Object.values(nodes)) {
    const hit = pickFrom(nodeOut);
    if (hit) return hit;
  }
  return undefined;
}

/** 拼出取 ComfyUI 输出文件的 `/view` URL；baseUrl 结尾的斜杠会先去掉。 */
export function comfyViewUrl(baseUrl: string, ref: ComfyOutputRef): string {
  const base = baseUrl.replace(/\/$/, "");
  const q = new URLSearchParams({
    filename: ref.filename,
    subfolder: ref.subfolder,
    type: ref.type,
  });
  return `${base}/view?${q.toString()}`;
}
