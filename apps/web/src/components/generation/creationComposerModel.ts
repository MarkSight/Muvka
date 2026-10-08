/**
 * 生成 composer 的纯逻辑层：入参是标准 `GenerationRecipe` 加 UI 能力投影，产出各控件要显示的选项、
 * 要显示的冲突与建议修法。
 *
 * 数据通道：`projectGenerationCapabilityForUi`（服务端）→ `props.capability` → 本模块 →
 * `GenerationComposer`；远端 `POST /api/generations/validate` 由父级（Shell）发起，冲突经
 * `props.remoteConflicts` 回流。
 * 边界：不发请求、不读 provider 名、不改 recipe——这里只算候选值，落到草稿上的是用户动作。
 * 不变量：
 *   1. 即时反馈用投影重建 `GenerationCapabilityProfile`，再交给共享的
 *      `validateGenerationRecipeCapability`，与 validate API、提交解析器同一个校验 owner（D-017）；
 *   2. 非法选择不静默丢弃：只提出修法，应用与否由用户点按钮决定（D-009）；
 *   3. `null` 投影表示能力数据还没到（首次校验往返前），走 `FALLBACK_*` 兜底值；投影的 `modes`
 *      为空按同一路径处理；投影的 modality 与入参不一致时整块忽略。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-009 / D-016 / D-017）
 */

import type { CreationModelCatalogEntry } from "@/lib/creationModelCatalog";
import {
  CREATION_GENERATION_OUTPUT_COUNT_MAX,
  type CreationGenerationMode,
  type GenerationAudioOutputPolicy,
  type GenerationCapabilityConflict,
  type GenerationCapabilityProfile,
  type GenerationInputRole,
  type GenerationModality,
  type GenerationRecipe,
  type GenerationRecipeInput,
  GenerationRecipeSchema,
  MEDIA_ASPECT_CATALOG,
  RESOLUTION_ORDER,
  type projectGenerationCapabilityForUi,
  sortAspects,
  sortDurations,
  sortResolutions,
  validateGenerationRecipeCapability,
} from "@markartland/shared";

/**
 * composer 消费的 UI 能力投影（D-017 / T-E05-F02-027）。字段是能力 profile 的展示子集：
 * `profileRef` 形如 `<provider>:<model>:<version>`，`modes[].inputRoles` 带每个角色的 min/max。
 */
export type UiCapabilityProjection = ReturnType<typeof projectGenerationCapabilityForUi>;
/** 投影里的单个创作模式（一种输入组合）；选项、上限与音频策略都按它取。 */
export type UiModeCapability = UiCapabilityProjection["modes"][number];

/** 按画幅收窄的 recipe 形态（共享 recipe 是可辨识联合，展开会丢掉辨识字段）。 */
export type ImageGenerationRecipe = Extract<GenerationRecipe, { modality: "image" }>;
/** 视频侧的收窄形态，用途同上。 */
export type VideoGenerationRecipe = Extract<GenerationRecipe, { modality: "video" }>;

/**
 * 草稿停止变动后多久请求一次远端校验，单位 ms（D-002/D-009）。组件用
 * `setTimeout(VALIDATION_DEBOUNCE_MS)`；这个常量与下面的判定函数让阈值本身可以被单测。
 */
export const VALIDATION_DEBOUNCE_MS = 300;

/** 距离上次改动已过 `delayMs` 即可发校验请求（默认阈值 300ms）。 */
export function isValidationDebounceElapsed(
  elapsedMs: number,
  delayMs: number = VALIDATION_DEBOUNCE_MS,
): boolean {
  return elapsedMs >= delayMs;
}

/**
 * 用 UI 投影重建共享的 `GenerationCapabilityProfile`，让本地预检与 validate API、提交解析器用的是
 * 同一个校验实现。`endpoint` / `channel` / `responseContract` 不参与能力判定，这里填标记值只为让
 * 严格 schema 接受这个形状。
 */
export function capabilityProjectionToValidationProfile(
  projection: UiCapabilityProjection,
): GenerationCapabilityProfile {
  return {
    providerId: projection.providerId,
    modelName: projection.modelName,
    profileVersion: projection.profileRef.split(":")[2] || "ui-projection",
    modality: projection.modality,
    channel: "ui-projection",
    modes: projection.modes.map((mode) => ({
      mode: mode.mode,
      endpoint: "ui-projection",
      inputs: mode.inputRoles.map((entry) => ({
        role: entry.role,
        min: entry.min,
        max: entry.max,
      })),
      maxMixedInputs: mode.maxMixedInputs,
      aspect: { kind: mode.aspect.kind, values: [...mode.aspect.values] },
      resolutionDurations: mode.resolutionDurations.map((entry) => ({
        resolution: entry.resolution,
        durationsSec: [...entry.durationsSec],
      })),
      audioOutput: mode.audioOutput,
      frameRatePolicies: [...mode.frameRatePolicies],
      economyMode: mode.economyMode,
    })),
    responseContract: "ui-projection",
  };
}

/**
 * 本地即时能力反馈（D-009 第一层）。草稿本身的结构问题由 `draftIssues` 单独报告——共享校验器遇到
 * 结构非法的 recipe 会抛错，这里吞掉它并返回空数组，避免把「结构错误」误报成「能力冲突」。
 */
export function localCapabilityConflicts(
  recipe: GenerationRecipe,
  projection: UiCapabilityProjection,
): GenerationCapabilityConflict[] {
  try {
    return validateGenerationRecipeCapability({
      recipe,
      profile: capabilityProjectionToValidationProfile(projection),
    });
  } catch {
    return [];
  }
}

/** 草稿的一处结构问题；`path` 直接来自 zod，`messageKey` 是共享文案键，由组件翻译。 */
export interface ComposerDraftIssue {
  path: readonly (string | number)[];
  messageKey: string;
}

/**
 * 结构上非法的草稿（例如清空 prompt 又没有任何参考、模式切到 `first` 却缺首帧输入）。返回 zod 的
 * issue 路径与共享文案键，让 composer 在提交被拒之前就能在字段旁显示问题。
 */
export function draftIssues(recipe: GenerationRecipe): ComposerDraftIssue[] {
  const parsed = GenerationRecipeSchema.safeParse(recipe);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => ({
    path: issue.path as (string | number)[],
    messageKey: issue.message,
  }));
}

/** 按 (code, path) 合并本地与远端冲突；重复时保留先到的本地结果。 */
export function mergeComposerConflicts(
  local: readonly GenerationCapabilityConflict[],
  remote: readonly GenerationCapabilityConflict[],
): GenerationCapabilityConflict[] {
  const seen = new Set<string>();
  const merged: GenerationCapabilityConflict[] = [];
  for (const conflict of [...local, ...remote]) {
    const key = `${conflict.code}:${conflict.path.join("|")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(conflict);
  }
  return merged;
}

/**
 * D-009 L-006 的音频语义。`none` 整块隐藏控件（recipe 保留用户原先的选择，由冲突面板解释问题）；
 * `always` 锁死原生音画并给出「原生音画」说明；`optional` 提供静音/原生二选一。recipe 只由用户动作改变。
 */
export type AudioControlState =
  | { kind: "hidden"; intent: "silent" }
  | { kind: "choice"; intent: "silent" | "native" }
  | { kind: "locked-native"; intent: "native" };

/**
 * 按模式的音频输出策略算出控件形态与应显示的 intent。`hidden` 与 `locked-native` 都返回固定的 intent，
 * 只有 `choice` 沿用传入的 `current`。
 */
export function audioControlState(
  policy: GenerationAudioOutputPolicy,
  current: "silent" | "native",
): AudioControlState {
  if (policy === "none") return { kind: "hidden", intent: "silent" };
  if (policy === "always") return { kind: "locked-native", intent: "native" };
  return { kind: "choice", intent: current === "native" ? "native" : "silent" };
}

/** 参考项的身份：同一版本 ID 配同一角色算同一个输入。 */
export function referenceInputKey(
  input: Pick<GenerationRecipeInput, "mediaVersionId" | "role">,
): string {
  return `${input.mediaVersionId}:${input.role}`;
}

/** 按当前（展示）顺序把 ordinal 重排成 0..n-1；已经是目标值的对象不重建。 */
export function renumberReferenceInputs(
  inputs: readonly GenerationRecipeInput[],
): GenerationRecipeInput[] {
  return inputs.map((input, index) =>
    input.ordinal === index ? input : { ...input, ordinal: index },
  );
}

/**
 * D-014/D-002 #2：把序号为 `ordinal` 的参考与相邻项交换（-1 上移、+1 下移）。越界或找不到该序号时
 * 返回重排后的原列表而不是 null，调用方（`onRecipeChange`）不必为边界写分支。
 */
export function moveReferenceInput(
  inputs: readonly GenerationRecipeInput[],
  ordinal: number,
  delta: -1 | 1,
): GenerationRecipeInput[] {
  const ordered = [...inputs].sort((a, b) => a.ordinal - b.ordinal);
  const index = ordered.findIndex((input) => input.ordinal === ordinal);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= ordered.length) return renumberReferenceInputs(ordered);
  const current = ordered[index];
  const neighbor = ordered[target];
  if (!current || !neighbor) return renumberReferenceInputs(ordered);
  const moved = [...ordered];
  moved[index] = neighbor;
  moved[target] = current;
  return renumberReferenceInputs(moved);
}

/** 按身份键删除参考并重排序号；找不到的键忽略，传 Set 与数组都接受。 */
export function removeReferenceInputs(
  inputs: readonly GenerationRecipeInput[],
  keys: readonly string[] | ReadonlySet<string>,
): GenerationRecipeInput[] {
  const doomed = keys instanceof Set ? keys : new Set(keys);
  const kept = inputs
    .filter((input) => !doomed.has(referenceInputKey(input)))
    .sort((a, b) => a.ordinal - b.ordinal);
  return renumberReferenceInputs(kept);
}

/**
 * D-009：只有「角色不被当前模式接受」（`input_role_unsupported`）的参考才是确认移除流程的候选
 * （path 形如 `["inputs", ordinal, "role"]`）。数量/时长类冲突不给移除建议——由用户自己决定丢哪个。
 */
export function conflictedReferenceKeys(
  recipe: GenerationRecipe,
  conflicts: readonly GenerationCapabilityConflict[],
): string[] {
  const ordinals = new Set<number>();
  for (const conflict of conflicts) {
    if (conflict.code !== "input_role_unsupported") continue;
    const ordinal = conflict.path[1];
    if (typeof ordinal === "number") ordinals.add(ordinal);
  }
  if (ordinals.size === 0) return [];
  const keys: string[] = [];
  for (const input of recipe.inputs) {
    if (ordinals.has(input.ordinal)) keys.push(referenceInputKey(input));
  }
  return keys;
}

/**
 * D-009 建议修法：把输出控件（画幅/分辨率/时长/帧率/音频意图/经济模式）改到首个允许值；当前模式
 * 已不存在时连同模式一起切到首个可用模式。不需要修时返回原对象且 `changed=false`（对象引用不变，
 * 便于用相等性判断）；是否应用始终由用户点按钮决定。
 */
export interface SuggestedRecipeFix {
  recipe: GenerationRecipe;
  /** 候选是否与入参不同；false 时 `recipe` 就是入参本身。 */
  changed: boolean;
}

/**
 * 按投影给出可应用的修法：当前模式还在投影里就只收敛输出块，不在就切到首个可用模式；
 * 投影一个模式都没有时原样返回。
 */
export function suggestedRecipeFix(
  recipe: GenerationRecipe,
  projection: UiCapabilityProjection,
): SuggestedRecipeFix {
  const modeCapability = projection.modes.find((mode) => mode.mode === recipe.mode) ?? null;
  if (!modeCapability) {
    const fallbackMode = projection.modes[0];
    if (!fallbackMode) return { recipe, changed: false };
    return conformToModeCapability({ ...recipe, mode: fallbackMode.mode }, fallbackMode, true);
  }
  return conformToModeCapability(recipe, modeCapability, false);
}

/**
 * 把输出块收敛到给定模式能力：每项取「当前值仍在允许集里 ? 当前值 : 首个允许值」，时长为空时不改；
 * 经济模式在模式不支持时关掉（`false`，不是 `undefined`）。`modeChanged` 由调用方传入，用于把
 * 「模式被换掉」也算成一次变更。
 */
export function conformToModeCapability(
  recipe: GenerationRecipe,
  modeCapability: UiModeCapability,
  modeChanged: boolean,
): SuggestedRecipeFix {
  if (recipe.modality === "image") {
    const img = recipe.output.image;
    const aspects = aspectOptionsFor(modeCapability);
    const aspect = aspects.includes(img.aspect) ? img.aspect : (aspects[0] ?? img.aspect);
    const resolutions = resolutionOptionsFor(modeCapability);
    const resolution = resolutions.includes(img.resolution)
      ? img.resolution
      : (resolutions[0] ?? img.resolution);
    const candidate: GenerationRecipe = {
      ...recipe,
      output: {
        image: {
          ...img,
          aspect,
          resolution,
        },
      },
    };
    const changed = modeChanged || aspect !== img.aspect || resolution !== img.resolution;
    return changed ? { recipe: candidate, changed } : { recipe, changed: false };
  }
  const video = recipe.output.video;
  const aspects = aspectOptionsFor(modeCapability);
  const aspect = aspects.includes(video.aspect) ? video.aspect : (aspects[0] ?? video.aspect);
  const resolutionEntry =
    modeCapability.resolutionDurations.find((entry) => entry.resolution === video.resolution) ??
    modeCapability.resolutionDurations[0];
  const resolution = resolutionEntry?.resolution ?? video.resolution;
  const durations = resolutionEntry?.durationsSec ?? [];
  const durationSec = durations.includes(video.durationSec)
    ? video.durationSec
    : (durations[0] ?? video.durationSec);
  const frameRatePolicy = modeCapability.frameRatePolicies.includes(video.frameRatePolicy)
    ? video.frameRatePolicy
    : (modeCapability.frameRatePolicies[0] ?? video.frameRatePolicy);
  const audio = audioControlState(modeCapability.audioOutput, video.audioIntent);
  const economyMode =
    recipe.controls.economyMode && !modeCapability.economyMode
      ? false
      : recipe.controls.economyMode;
  const candidate: GenerationRecipe = {
    ...recipe,
    output: {
      video: {
        ...video,
        aspect,
        resolution,
        durationSec,
        frameRatePolicy,
        audioIntent: audio.intent,
      },
    },
    controls: { ...recipe.controls, economyMode },
  };
  const changed =
    modeChanged ||
    aspect !== video.aspect ||
    resolution !== video.resolution ||
    durationSec !== video.durationSec ||
    frameRatePolicy !== video.frameRatePolicy ||
    audio.intent !== video.audioIntent ||
    economyMode !== recipe.controls.economyMode;
  // 无需修复时把入参原样交回（引用不变，调用方可用相等性快速判断）。
  return changed ? { recipe: candidate, changed } : { recipe, changed: false };
}

/**
 * 画幅控件的候选值，按模式的画幅策略取：`fixed` 用 §7.1 目录序（`sortAspects`）；
 * `adaptive` / `input_derived` 只有 `adaptive` 一个值；`adaptive_or_fixed` 把 `adaptive` 排在最前。
 * @see docs/design-rules/DESIGN.md（§7.1）
 */
export function aspectOptionsFor(modeCapability: UiModeCapability): string[] {
  switch (modeCapability.aspect.kind) {
    case "fixed":
      return sortAspects(modeCapability.aspect.values);
    case "adaptive":
    case "input_derived":
      return ["adaptive"];
    case "adaptive_or_fixed":
      return sortAspects(["adaptive", ...modeCapability.aspect.values]);
  }
}

/*
 * 20260912 重设计：规格 chip 的行内提示辅助（D-009 的展示层）。都是纯映射，让 composer 保持
 * 「只按 props 渲染」：哪些草稿问题显示在哪里、一条冲突指向哪个 chip。
 */

/**
 * 还没录入任何内容的草稿：prompt 为空且没有参考。这个状态是卡片的静止态，「需要 prompt」由
 * placeholder 表达，不渲染成错误框（空草稿无报错）。
 */
export function isPristineDraft(recipe: GenerationRecipe): boolean {
  return recipe.prompt.text.trim() === "" && recipe.inputs.length === 0;
}

/**
 * 行内提示要显示的结构问题。与 `draftIssues` 相同，只在 pristine 空草稿上隐藏
 * `generation_prompt_or_input_required`；其他结构问题（如过期的模式）在任何状态下都显示。
 */
export function visibleDraftIssues(recipe: GenerationRecipe): ComposerDraftIssue[] {
  const issues = draftIssues(recipe);
  if (!isPristineDraft(recipe)) return issues;
  return issues.filter((issue) => issue.messageKey !== "generation_prompt_or_input_required");
}

/** 一条冲突能高亮的字段键（对应规格 chip 行上的某个 chip）。 */
export type ComposerConflictField =
  | "mode"
  | "selection"
  | "aspect"
  | "resolution"
  | "duration"
  | "audio"
  | "count"
  | "prompt"
  | "inputs";

/**
 * 行内提示要显示的能力冲突。`recipe_incomplete` 是 validate API 对「空草稿」的说法（wire 契约见
 * `app/api/generations/validate`），它由 placeholder 隐含、用户也无法处理，所以任何状态下都不渲染
 * （空草稿无报错）。
 *
 * 20260912 修复：原先只在 pristine 草稿上过滤。父级会保留上一次 validate 的结果直到新结果到达，因此
 * 用户敲下第一个字符时，空草稿的 `recipe_incomplete` 还在 `props.remoteConflicts` 里；此时草稿已不是
 * pristine，这条过期抱怨就变成打字过程中的错误框。改成无条件过滤，堵住这个窗口。
 *
 * 其他冲突（本地或远端）在任何状态下都显示。
 */
export function visibleComposerConflicts(
  recipe: GenerationRecipe,
  conflicts: readonly GenerationCapabilityConflict[],
): GenerationCapabilityConflict[] {
  void recipe;
  // `recipe_incomplete` 不在共享的能力 code 联合里，只能按 wire 字符串比较。
  return conflicts.filter((conflict) => (conflict.code as string) !== "recipe_incomplete");
}

/**
 * 把冲突的 zod 风格 path 映射到被它指出的规格 chip，让提示只描边那一个 chip，而不是把整张卡框起来。
 * 未知 path 映射为空（宁可不标，也不标错）。
 */
export function conflictFieldKeys(
  conflicts: readonly GenerationCapabilityConflict[],
): Set<ComposerConflictField> {
  const fields = new Set<ComposerConflictField>();
  for (const conflict of conflicts) {
    const parts = conflict.path.map((segment) => String(segment));
    let field: ComposerConflictField | null = null;
    if (parts.includes("mode")) field = "mode";
    else if (parts[0] === "selection") field = "selection";
    else if (parts.includes("aspect")) field = "aspect";
    else if (parts.includes("resolution")) field = "resolution";
    else if (parts.includes("durationSec")) field = "duration";
    else if (parts.includes("audioIntent")) field = "audio";
    else if (parts.includes("count")) field = "count";
    else if (parts.includes("prompt")) field = "prompt";
    else if (parts[0] === "inputs") field = "inputs";
    if (field) fields.add(field);
  }
  return fields;
}

/**
 * D-009「非法控件不隐藏问题」：当前选中的值即使不合法也要留在 `<select>` 的可选集里（追加在末尾），
 * 这样非法选择与它的字段级冲突能一起被看到。
 */
export function optionsWithCurrent(options: readonly string[], current: string): string[] {
  return options.includes(current) ? [...options] : [...options, current];
}

/** 分辨率候选值按 §7.1 档位序（`sortResolutions`）；未知档位保持原相对顺序排在后面。 */
export function resolutionOptionsFor(modeCapability: UiModeCapability): string[] {
  return sortResolutions(modeCapability.resolutionDurations.map((entry) => entry.resolution));
}

/** VIDEO-RES-001：用户固定裁决的产品档位；原生别名只参与参数映射，不进入控件标签。 */
const VIDEO_RESOLUTION_TIERS = [
  { label: "480P", aliases: ["480p"] },
  { label: "720P", aliases: ["720p", "768p"] },
  { label: "1080P", aliases: ["1080p", "2k"] },
] as const;

export function videoResolutionLabel(resolution: string): string | null {
  return (
    VIDEO_RESOLUTION_TIERS.find((tier) =>
      tier.aliases.some((alias) => alias === resolution.trim().toLowerCase()),
    )?.label ?? null
  );
}

/** 固定三档；标准值优先于原生别名，null 表示不支持。保留目录原文供时长校验与提交。 */
export function videoResolutionChoices(mode: UiModeCapability | null) {
  return VIDEO_RESOLUTION_TIERS.map((tier) => ({
    label: tier.label,
    resolution: mode
      ? (tier.aliases
          .map(
            (alias) =>
              mode.resolutionDurations.find(
                (entry) => entry.resolution.trim().toLowerCase() === alias,
              )?.resolution,
          )
          .find((value) => value !== undefined) ?? null)
      : tier.aliases[0],
  }));
}

/**
 * 某个分辨率允许的时长，按 §7.1 排序（`sortDurations`）；该分辨率没有条目时退回投影里
 * 第一条分辨率，避免返回空集。
 */
export function durationOptionsFor(modeCapability: UiModeCapability, resolution: string): number[] {
  const entry =
    modeCapability.resolutionDurations.find((candidate) => candidate.resolution === resolution) ??
    modeCapability.resolutionDurations[0];
  return entry ? sortDurations(entry.durationsSec) : [];
}

/** 提交前「预期结果」摘要的字段；`outputSpec` 是人读的规格串，`pinnedModel` 仅 pinned 时有值。 */
export interface GenerationSummary {
  modality: GenerationModality;
  mode: string;
  selectionPolicy: "auto" | "pinned";
  /** `provider:model`；`auto` 时为 null（提交时由服务端解析）。 */
  pinnedModel: string | null;
  /** 人读规格串：图片是「张数 × 画幅 · 分辨率」，视频是「秒数 · 画幅 · 分辨率」。 */
  outputSpec: string;
  /** 视频的音频意图；图片恒为 null。 */
  audioIntent: "silent" | "native" | null;
  referenceCount: number;
}

/** D-002 #5：提交前从 recipe 推出的「预期结果」摘要。 */
export function buildGenerationSummary(recipe: GenerationRecipe): GenerationSummary {
  const outputSpec =
    recipe.modality === "image"
      ? `${recipe.output.image.count} × ${recipe.output.image.aspect} · ${recipe.output.image.resolution}`
      : `${recipe.output.video.durationSec}s · ${recipe.output.video.aspect} · ${recipe.output.video.resolution}${
          (recipe.output.video.count ?? 1) > 1 ? ` · ×${recipe.output.video.count}` : ""
        }`;
  return {
    modality: recipe.modality,
    mode: recipe.mode,
    selectionPolicy: recipe.selection.policy,
    pinnedModel:
      recipe.selection.policy === "pinned"
        ? `${recipe.selection.providerId}:${recipe.selection.modelName}`
        : null,
    outputSpec,
    audioIntent: recipe.modality === "video" ? recipe.output.video.audioIntent : null,
    referenceCount: recipe.inputs.length,
  };
}

/**
 * `POST /api/generations` 的客户端请求 id（C-005 幂等键）。`random` 可注入以便测试确定化，
 * 生产用 `crypto.randomUUID()`。
 */
export function newGenerationRequestId(random: () => string = () => crypto.randomUUID()): string {
  return random();
}

/*
 * 还没有能力投影时（例如首轮 validate 往返之前的第一份草稿）才用的通用兜底值。它们描述格式，
 * 不是某家 provider 或模型的能力；真实约束一律来自 `props.capability`（D-017「不复制 capability 常量」）。
 * 这里的取值不构成能力断言。
 */
const FALLBACK_IMAGE_ASPECT = "1:1";
// 20261007 图片分辨率 K 档兜底：图片默认档与各族模型目录的推荐档一致（都是 2K），
// 且 2K 在 Seedream（1K/2K/4K）与 ComfyUI 本地（1.5K/2K/4K）两条梯上都合法。
const FALLBACK_IMAGE_RESOLUTION = "2K";
const FALLBACK_VIDEO_ASPECT = "16:9";
const FALLBACK_VIDEO_RESOLUTION = "720p";
const FALLBACK_VIDEO_DURATION_SEC = 5;

/** 首轮 capability 尚未返回时，设置面板仍展示目标图中的通用选择；真实投影到达后由 profile 收窄。 */
export const FALLBACK_CREATION_ASPECT_OPTIONS = MEDIA_ASPECT_CATALOG.slice(0, 6).map(
  ({ value }) => value,
);
/** 视频侧的分辨率兜底梯（§7.1 前三档）。 */
export const FALLBACK_CREATION_RESOLUTION_OPTIONS = RESOLUTION_ORDER.slice(0, 3);
/**
 * 图片侧的分辨率兜底梯：图片生成的 K 档口径（1K/2K/4K），与真实图片模型声明
 * （Seedream 1K/2K/4K、目录推荐 2K）一致，不复用视频的 480p/720p/1080p。
 */
export const FALLBACK_CREATION_IMAGE_RESOLUTION_OPTIONS = ["1K", "2K", "4K"] as const;

/** 投影的 modality 与目标不一致时按无投影处理，避免拿图片能力去建视频草稿。 */
function projectionForModality(
  projection: UiCapabilityProjection | null,
  modality: GenerationModality,
): UiCapabilityProjection | null {
  return projection && projection.modality === modality ? projection : null;
}

/** 优先用偏好模式（`text`）；投影里没有就退到第一个可用模式，再没有才是 `text`。 */
function defaultModeFor(projection: UiCapabilityProjection | null, preferred: string): string {
  if (projection?.modes.some((mode) => mode.mode === preferred)) return preferred;
  return projection?.modes[0]?.mode ?? "text";
}

/**
 * 从能力（或兜底值）建某个模态的输出块。投影里第一个模式给出候选集：画幅与分辨率优先用兜底值（只要它在
 * 候选集里），否则取候选集第一个；时长单位为秒（`durationSec`），兜底 5s 不被该分辨率接受时取它的第一个
 * 合法档（D-019）。
 */
export function outputForModality(
  modality: "image",
  projection: UiCapabilityProjection | null,
): ImageGenerationRecipe["output"];
export function outputForModality(
  modality: "video",
  projection: UiCapabilityProjection | null,
): VideoGenerationRecipe["output"];
export function outputForModality(
  modality: GenerationModality,
  projection: UiCapabilityProjection | null,
): GenerationRecipe["output"] {
  const scoped = projectionForModality(projection, modality);
  const modeCapability = scoped?.modes[0] ?? null;
  if (modality === "image") {
    const aspects = modeCapability ? aspectOptionsFor(modeCapability) : [FALLBACK_IMAGE_ASPECT];
    const aspect = aspects.includes(FALLBACK_IMAGE_ASPECT)
      ? FALLBACK_IMAGE_ASPECT
      : (aspects[0] ?? FALLBACK_IMAGE_ASPECT);
    const resolutions = modeCapability
      ? resolutionOptionsFor(modeCapability)
      : [FALLBACK_IMAGE_RESOLUTION];
    const resolution = resolutions.includes(FALLBACK_IMAGE_RESOLUTION)
      ? FALLBACK_IMAGE_RESOLUTION
      : (resolutions[0] ?? FALLBACK_IMAGE_RESOLUTION);
    return {
      image: {
        count: 1,
        aspect,
        resolution,
        format: "png",
      },
    };
  }
  const audio = audioControlState(modeCapability?.audioOutput ?? "always", "native");
  const aspects = modeCapability ? aspectOptionsFor(modeCapability) : [FALLBACK_VIDEO_ASPECT];
  const aspect = aspects.includes(FALLBACK_VIDEO_ASPECT)
    ? FALLBACK_VIDEO_ASPECT
    : (aspects[0] ?? FALLBACK_VIDEO_ASPECT);
  const resolutions = modeCapability
    ? resolutionOptionsFor(modeCapability)
    : [FALLBACK_VIDEO_RESOLUTION];
  const resolution = resolutions.includes(FALLBACK_VIDEO_RESOLUTION)
    ? FALLBACK_VIDEO_RESOLUTION
    : (resolutions[0] ?? FALLBACK_VIDEO_RESOLUTION);
  const resolutionEntry =
    modeCapability?.resolutionDurations.find((entry) => entry.resolution === resolution) ??
    modeCapability?.resolutionDurations[0];
  const durations = resolutionEntry?.durationsSec ?? [FALLBACK_VIDEO_DURATION_SEC];
  const durationSec = durations.includes(FALLBACK_VIDEO_DURATION_SEC)
    ? FALLBACK_VIDEO_DURATION_SEC
    : (durations[0] ?? FALLBACK_VIDEO_DURATION_SEC);
  return {
    video: {
      durationSec,
      aspect,
      resolution,
      frameRatePolicy: modeCapability?.frameRatePolicies[0] ?? "provider_native",
      audioIntent: audio.intent,
      format: "mp4",
      count: 1,
    },
  };
}

/**
 * D-002 #1：空态草稿的初始值。默认视频 + 文生路线，输出块取投影（没投影时取兜底格式）；
 * 图片草稿的 `controls` 只有 `promptEnhancement`，视频同理，选择策略是 `auto`（提交时由服务端解析模型）。
 */
export function initialGenerationRecipe(
  modality: GenerationModality = "video",
  projection: UiCapabilityProjection | null = null,
): GenerationRecipe {
  const scoped = projectionForModality(projection, modality);
  const mode = defaultModeFor(scoped, "text") as CreationGenerationMode;
  if (modality === "image") {
    return {
      modality: "image",
      mode,
      prompt: { text: "" },
      inputs: [],
      controls: { promptEnhancement: false },
      selection: { policy: "auto" },
      output: outputForModality("image", projection),
    };
  }
  return {
    modality: "video",
    mode,
    prompt: { text: "" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
    output: outputForModality("video", projection),
  };
}

/**
 * 模态切换：prompt、controls、selection 与参考都保留；输出块按新模态重建，模式退回该模态首个受支持的。
 * 新模态不接受的参考会变成冲突（走确认移除流程），不在这里删（D-009）。
 */
export function retargetRecipeModality(
  recipe: GenerationRecipe,
  modality: GenerationModality,
  projection: UiCapabilityProjection | null,
): GenerationRecipe {
  if (recipe.modality === modality) return recipe;
  const scoped = projectionForModality(projection, modality);
  const mode = defaultModeFor(scoped, recipe.mode) as CreationGenerationMode;
  if (modality === "image") {
    return {
      modality: "image",
      mode,
      prompt: recipe.prompt,
      inputs: recipe.inputs,
      controls: recipe.controls,
      selection: recipe.selection,
      output: outputForModality("image", projection),
    };
  }
  return {
    modality: "video",
    mode,
    prompt: recipe.prompt,
    inputs: recipe.inputs,
    controls: recipe.controls,
    selection: recipe.selection,
    output: outputForModality("video", projection),
  };
}

// ── 受控更新辅助 ─────────────────────────────────────────────────────────────────

/*
 * 共享的 `GenerationRecipe` 是可辨识联合，组件里直接展开会把联合塌成无法辨识的对象；这些函数按
 * modality 收窄，保证每次受控更新返回的仍是合法的 `GenerationRecipe`。下面几个「两边一样」的分支
 * 是收窄所必需的，不是重复代码。
 */

/** 替换参考列表（序号已由 tray 辅助重排过）。 */
export function withRecipeInputs(
  recipe: GenerationRecipe,
  inputs: GenerationRecipeInput[],
): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, inputs };
  return { ...recipe, inputs };
}

/** 替换 prompt 正文，保留可选的负向提示等其他 prompt 字段。 */
export function withPromptText(recipe: GenerationRecipe, text: string): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, prompt: { ...recipe.prompt, text } };
  return { ...recipe, prompt: { ...recipe.prompt, text } };
}

/** 替换创作模式（不重映射参考；参考的角色由 catalog 模型负责）。 */
export function withRecipeMode(
  recipe: GenerationRecipe,
  mode: CreationGenerationMode,
): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, mode };
  return { ...recipe, mode };
}

/** 替换 controls 整块（调用方负责传入完整的 controls）。 */
export function withRecipeControls(
  recipe: GenerationRecipe,
  controls: GenerationRecipe["controls"],
): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, controls };
  return { ...recipe, controls };
}

/** 替换 selection（`auto` 或 pinned 的 provider/model）。 */
export function withRecipeSelection(
  recipe: GenerationRecipe,
  selection: GenerationRecipe["selection"],
): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, selection };
  return { ...recipe, selection };
}

/** 局部修改视频输出块；图片 recipe 原样返回。 */
export function withVideoOutput(
  recipe: GenerationRecipe,
  patch: Partial<VideoGenerationRecipe["output"]["video"]>,
): GenerationRecipe {
  if (recipe.modality !== "video") return recipe;
  return { ...recipe, output: { video: { ...recipe.output.video, ...patch } } };
}

/** 局部修改图片输出块；视频 recipe 原样返回。 */
export function withImageOutput(
  recipe: GenerationRecipe,
  patch: Partial<ImageGenerationRecipe["output"]["image"]>,
): GenerationRecipe {
  if (recipe.modality !== "image") return recipe;
  return { ...recipe, output: { image: { ...recipe.output.image, ...patch } } };
}

/* --- 20260925 输入卡重设计：@ 提及（引用已上传资产） ---------------------- */

/**
 * 从提示词正文与光标位置解析 @ 提及的触发点。光标前一位是「@」（光标不可用时——jsdom 和测试里——
 * 看值末尾）就打开提及菜单，否则关闭。返回「@」的下标与插入位置；关闭时返回 null。
 */
export function resolveMentionCaret(
  value: string,
  selectionStart: number | null | undefined,
): { trigger: number; caret: number } | null {
  const caret =
    typeof selectionStart === "number" && selectionStart > 0 ? selectionStart : value.length;
  if (caret > 0 && value[caret - 1] === "@") return { trigger: caret - 1, caret };
  if (value.endsWith("@")) return { trigger: value.length - 1, caret: value.length };
  return null;
}

/**
 * 把触发用的「@」替换成 `@{label} ` 记号。提及仍只是提示词正文——被引用的媒体本身另走 recipe input
 *（对应参考截图里的「@图片1 模仿 @视频1」写法）。
 */
export function insertMentionText(
  value: string,
  mention: { trigger: number; caret: number },
  label: string,
): string {
  return `${value.slice(0, mention.trigger)}@${label} ${value.slice(mention.caret)}`;
}

/* --- 20260925 工具栏重设计：模型目录与 @ 资产选项 --------------------------- */

/**
 * 父级持有的 `GET /api/me/catalog` 模型目录里的一行（D-012：composer 不取数）。`tier` 为 `user` 的行
 * 是用户自己配置的连接，`tier` 为 `system` 的行是官方预设（暂未随发行提供——在列出来之前菜单显示
 * `t.generationComposerModelEmpty`）。
 */
export interface ComposerModelOption {
  providerId: string;
  providerName: string;
  /** provider 侧的模型名，也是 pin 到 recipe 里的标识。 */
  modelName: string;
  /** 展示名；可能是空串，界面退回 `modelName`。 */
  name: string;
  /** 该模型服务的模态（`image` / `video`），按草稿模态过滤用。 */
  kind: string;
  /** `user` 为用户配置的连接，`system` 为官方预设（行上带 `t.generationComposerModelPreset` 标签）。 */
  tier: string;
}

/**
 * 工具条 @ 菜单可选为草稿参考的一条库素材，字段是 `CreationAssetItem`
 *（`lib/client/creationHomeClient.ts`，`GET /api/creation/assets` 分页）的镜像——composer 只渲染行并
 * 上报选中项；角色推断与写回 recipe 都留在 shell（D-012）。
 */
export interface ComposerReferenceOption {
  /** 媒体版本 id，授权媒体入口 `mediaVersionUrl` 用它拼 URL。 */
  id: string;
  /** `image` / `video` / `audio`，决定行里渲染缩略图还是种类图标。 */
  mediaKind: string;
  /** MIME 类型；没有 `displayName` 时当行的显示名。 */
  mediaType: string;
  /** 文件大小，单位 bytes。 */
  byteLength: number;
  /** 像素宽；非图片或未知时为 null。 */
  width: number | null;
  /** 像素高；非图片或未知时为 null。 */
  height: number | null;
  /** 时长，单位 ms；非视频/音频或未知时为 null。 */
  durationMs: number | null;
  /** 帧率；null 表示未知。 */
  fps: number | null;
  hasAudioTrack: boolean;
  /** 创建时间，epoch ms。 */
  createdAt: number;
  /** 来源类型；null 表示未记录（旧版本数据）；上传得到的是 `upload`。 */
  sourceKind: string | null;
  /** 原始上传文件名；生成产物没有文件名，为 null。 */
  displayName: string | null;
}

/** 过滤出服务该草稿模态的目录行，保持 provider 顺序。 */
export function modelOptionsForModality(
  options: readonly ComposerModelOption[],
  modality: GenerationModality,
): ComposerModelOption[] {
  return options.filter((option) => option.kind === modality);
}

/** 按 provider 给目录行分组，组内与组间都保持首次出现的顺序。 */
export function modelOptionsByProvider(
  options: readonly ComposerModelOption[],
): Array<{ providerId: string; providerName: string; models: ComposerModelOption[] }> {
  const groups: Array<{ providerId: string; providerName: string; models: ComposerModelOption[] }> =
    [];
  const byId = new Map<
    string,
    { providerId: string; providerName: string; models: ComposerModelOption[] }
  >();
  for (const option of options) {
    const existing = byId.get(option.providerId);
    if (existing) {
      existing.models.push(option);
      continue;
    }
    const group = {
      providerId: option.providerId,
      providerName: option.providerName,
      models: [option],
    };
    groups.push(group);
    byId.set(option.providerId, group);
  }
  return groups;
}

/**
 * 草稿的 pinned 选择指向的目录行；`auto` 时返回 null。pinned 的行从目录里消失时同样返回 null——
 * 过期的 pin 仍留在 recipe 里可见，由能力冲突解释。
 */
export function selectedModelOption(
  recipe: GenerationRecipe,
  options: readonly ComposerModelOption[],
): ComposerModelOption | null {
  const selection = recipe.selection;
  if (selection.policy !== "pinned") return null;
  const { providerId, modelName } = selection;
  return (
    options.find((option) => option.providerId === providerId && option.modelName === modelName) ??
    null
  );
}

/* --- 20260926 模型选择器重设计：家族级选项 ---------------------------------- */

/**
 * One row of the composer's model dropdown: a whole model *family*
 * ("MiniMax H3" / "ComfyUI 图像" / "Seedance 2.5"), never a single
 * capability profile. The recipe still pins a concrete (providerId, modelName)
 * — a family is resolved to the profile serving the draft's mode by
 * `applyFamily` in creationCatalogModel — so the trigger never again shows a
 * raw `comfyui:comfyui-minimax-h3-configa-ref2va:cwf_…` string (20260926
 * 反馈: 模型一栏只显示一个模型总称).
 */
export interface ComposerModelFamilyOption {
  /** Family id — opaque, also what `applyFamily` takes. */
  id: string;
  /** Localized family name (the catalog row's `familyLabel`). */
  label: string;
  /** Locale-neutral fallback used when `label` is empty. */
  fallbackLabel: string;
  /** Every profile of the family for the draft's modality. */
  options: ComposerModelOption[];
}

/**
 * Locale-independent fallback label for a family whose catalog row carries no
 * `familyLabel`: named families read as their slug (`minimax-h3-local` →
 * "minimax h3 local") and a self-registered profile (`providerId:modelName`)
 * as its provider plus the profile's last slug segment. Never a fake brand.
 */
export function composerModelFamilyFallbackLabel(id: string): string {
  const cleaned = id
    .replace(/:/g, " ")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .join(" ");
  return cleaned || id;
}

/** Applies a family option: the localized label when present, else the fallback. */
export function composerModelFamilyLabel(family: ComposerModelFamilyOption): string {
  return family.label.trim() || family.fallbackLabel;
}

/**
 * The dropdown's rows: one per family serving the draft's modality, order
 * preserved from the catalog. Everything a row needs is already resolved by
 * the caller (the api catalog carries `familyId`/`familyProviderName`, and
 * `familyLabel` is the localized family name), so this stays a pure
 * projection the unit tests can drive directly.
 */
export function draftFamilyOptions(
  recipe: GenerationRecipe,
  catalog: readonly CreationModelCatalogEntry[],
): ComposerModelFamilyOption[] {
  const out: ComposerModelFamilyOption[] = [];
  const byId = new Map<string, ComposerModelFamilyOption>();
  for (const entry of catalog) {
    if (entry.capability.modality !== recipe.modality) continue;
    const option: ComposerModelOption = {
      providerId: entry.capability.providerId,
      providerName: entry.familyProviderName,
      modelName: entry.capability.modelName,
      name: entry.familyLabel,
      kind: entry.capability.modality,
      tier: "user",
    };
    const existing = byId.get(entry.familyId);
    if (existing) {
      existing.options.push(option);
      continue;
    }
    const family: ComposerModelFamilyOption = {
      id: entry.familyId,
      label: entry.familyLabel,
      fallbackLabel: composerModelFamilyFallbackLabel(entry.familyId),
      options: [option],
    };
    out.push(family);
    byId.set(entry.familyId, family);
  }
  return out;
}

/**
 * The family the draft's selection or mode resolves to (the dropdown's checked
 * row and its trigger label):
 *   1. the family owning the pinned profile, when it is still offered;
 *   2. otherwise the first family that can serve the draft's mode;
 *   3. otherwise the first family of the modality.
 * Mirrors `familyForRecipe` so the trigger and the menu never disagree.
 */
export function selectedDraftFamily(
  recipe: GenerationRecipe,
  catalog: readonly CreationModelCatalogEntry[],
  families: readonly ComposerModelFamilyOption[],
): ComposerModelFamilyOption | null {
  const selection = recipe.selection;
  if (selection.policy === "pinned") {
    const pinned = families.find((family) =>
      family.options.some(
        (option) =>
          option.providerId === selection.providerId && option.modelName === selection.modelName,
      ),
    );
    if (pinned) return pinned;
  }
  const modesOf = (family: ComposerModelFamilyOption): string[] => [
    ...new Set(
      catalog
        .filter((entry) => entry.familyId === family.id)
        .flatMap((entry) => entry.capability.modes.map((mode) => mode.mode)),
    ),
  ];
  return families.find((family) => modesOf(family).includes(recipe.mode)) ?? families[0] ?? null;
}

/** 工具条规格触发器的文案：图片是 `16:9 · 1024x1024 · ×2`，视频使用 VIDEO-RES-001 产品档。
 * 视频选了多条（`count > 1`）时追加 `· ×N`；单条不带，避免常驻噪音。`adaptive` 画幅换成调用方给
 * 的本地化文案（`t.generationComposerAspectAdaptive`）。
 */
export function composerSpecTriggerLabel(recipe: GenerationRecipe, adaptiveLabel: string): string {
  if (recipe.modality === "image") {
    const image = recipe.output.image;
    const aspect = image.aspect === "adaptive" ? adaptiveLabel : image.aspect;
    return `${aspect} · ${image.resolution} · ×${image.count}`;
  }
  const video = recipe.output.video;
  const aspect = video.aspect === "adaptive" ? adaptiveLabel : video.aspect;
  const countSuffix = (video.count ?? 1) > 1 ? ` · ×${video.count}` : "";
  const resolution = videoResolutionLabel(video.resolution);
  return `${aspect}${resolution ? ` · ${resolution}` : ""} · ${video.durationSec}s${countSuffix}`;
}

/** 创作输出数量按钮：1–4 四档；当前值超出范围时也列出来（D-009：非法值保持可见）。 */
export function countChoicesFor(current: number): number[] {
  const base = Array.from(
    { length: CREATION_GENERATION_OUTPUT_COUNT_MAX },
    (_, index) => index + 1,
  );
  return base.includes(current) ? base : [...base, current].sort((a, b) => a - b);
}

/**
 * 20260926 图片规格对齐即梦: quality prefix of the K ladder tiers —
 * `标清 1K` / `标清 1.5K` / `高清 2K` / `超清 4K` in the reference panel.
 * 1K 与 1.5K 不会在同一家模型上同时声明，共用标清前缀。Tiers outside
 * the ladder (768P, 1080p, 1024x1024, …) render verbatim with no prefix.
 */
export type ResolutionTierQuality = "standard" | "hd" | "uhd";

export function resolutionTierQuality(resolution: string): ResolutionTierQuality | null {
  switch (resolution.trim().toLowerCase()) {
    case "1k":
    case "1.5k":
      return "standard";
    case "2k":
      return "hd";
    case "4k":
      return "uhd";
    default:
      return null;
  }
}

/** `1024x1024` → `{width: 1024, height: 1024}`；`768P`、`auto`、`2K` 这类命名档返回 null。 */
export function parseResolutionSize(resolution: string): { width: number; height: number } | null {
  const match = /^(\d{2,5})x(\d{2,5})$/.exec(resolution.trim());
  if (!match) return null;
  const width = Number.parseInt(match[1] ?? "", 10);
  const height = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { width, height };
}

/*
 * 20261004 视频规格对齐即梦：画幅选项的小方框必须跟着比例变形（参考图红框）。纯 CSS 的
 * `aspect-ratio` 会被固定宽高覆盖，所以这里按比例算出适配到固定包围盒里的实际像素尺寸，
 * 组件以内联 width/height 落地。
 */

/** 画幅方框的包围盒：比例按此盒等比缩放（21:9 贴满宽、9:16 贴满高）。 */
export const RATIO_ICON_BOX = { maxWidth: 14, maxHeight: 14 } as const;

/**
 * `21:9` → 贴进包围盒的方框像素尺寸（14×6）；`adaptive`、`auto` 这类没有固定比例的值返回 null，
 * 由调用方渲染回退形状。
 */
export function ratioIconBoxSize(aspect: string): { width: number; height: number } | null {
  const match = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(aspect.trim());
  if (!match) return null;
  const width = Number.parseFloat(match[1] ?? "");
  const height = Number.parseFloat(match[2] ?? "");
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const scale = Math.min(RATIO_ICON_BOX.maxWidth / width, RATIO_ICON_BOX.maxHeight / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}
