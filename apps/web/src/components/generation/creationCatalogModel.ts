/**
 * composer 的目录驱动逻辑（首页生成卡重设计 2026-09-24）：把模型目录与标准 recipe 变成「选哪家模型、
 * 有哪些创作路线、参考怎么排」的纯函数。
 *
 * 它修掉上一版 composer 的三个可用性问题：
 *   1. 默认值——草稿从所选模型族的推荐合法值起步，不是等一次 validate 来修格式；
 *   2. 模型——用户选的是模型族（「MiniMax H3 · 本地」），recipe 钉住的是该族服务当前模式的具体 profile；
 *      一族跨两个 workflow（本地 H3 的 I2V 与 Ref2VA）时表现为一个模型，并集里每个模式都可达；
 *   3. 参考——加参考时按模式需要分配角色并推进模式（文生 → 首帧 → 首尾帧 → 多参考），不再一律追加
 *      `reference_image` 再报冲突。
 *
 * 数据通道：`GET /api/generations/catalog` → `props.catalog` → 本模块 → `GenerationComposer`。
 * 边界：不发请求、不改 recipe、不判断某家 provider 实际能做什么。能力一律以目录条目的能力投影为准，
 * 目录组装与按用户的可用性判定在 `lib/server/creationGenerationRegistry.ts`，家族标签与推荐值在
 * `creationModelCatalog.ts`；本模块不新增能力断言（相关契约测试：`creationGenerationRegistry.test.ts`）。
 * 不变量：任何重映射都不删输入——模式接不下的参考会出现在冲突与确认移除流程里（D-009）。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-009 / D-016）
 */

import type {
  CreationModelCatalogEntry,
  CreationModelRecommendation,
} from "@/lib/creationModelCatalog";
import type {
  CreationGenerationMode,
  GenerationInputRole,
  GenerationModality,
  GenerationRecipe,
  GenerationRecipeInput,
} from "@markartland/shared";
import {
  type UiCapabilityProjection,
  type UiModeCapability,
  aspectOptionsFor,
  audioControlState,
  initialGenerationRecipe,
  renumberReferenceInputs,
  resolutionOptionsFor,
} from "./creationComposerModel";

/** 创作路线的展示顺序；模式最多 7 个，顺序固定，不随目录里的先后变化。 */
export const MODE_ORDER: readonly CreationGenerationMode[] = [
  "text",
  "first",
  "first_last",
  "last",
  "reference",
  "edit",
  "extend",
];

/** 共享 recipe schema 按模态禁用的角色（见 `generationRecipe.ts`）：图片不吃帧与音视频参考。 */
const FORBIDDEN_ROLES: Record<GenerationModality, readonly GenerationInputRole[]> = {
  image: ["first_frame", "last_frame", "reference_video", "reference_audio"],
  video: [],
};

/** schema 要求必填角色的模式；要求的角色被禁用时该模式不可用（如图片的 `first`）。 */
const REQUIRED_ROLES: Partial<Record<CreationGenerationMode, readonly GenerationInputRole[]>> = {
  first: ["first_frame"],
  last: ["last_frame"],
  first_last: ["first_frame", "last_frame"],
  edit: ["edit_target"],
};

/**
 * 一个模型族（用户看到的一个选项）。`entries` 是该族在目录里的全部 profile，
 * `availability` 取其中最乐观的一个；`recommended` / `tierNotes` 取首个 entry 的声明。
 */
export interface ModelFamily {
  id: string;
  modality: GenerationModality;
  deployment: CreationModelCatalogEntry["deployment"];
  availability: CreationModelCatalogEntry["availability"];
  recommended: CreationModelRecommendation;
  tierNotes: CreationModelCatalogEntry["tierNotes"];
  entries: CreationModelCatalogEntry[];
  /** 该族所有 profile 可用模式的并集，按 `MODE_ORDER` 排列。 */
  modes: CreationGenerationMode[];
}

/** composer 视频模式菜单；全能参考与智能多帧共用 reference 能力，但策略语义不同。 */
export type VideoComposerRoute =
  | "text"
  | "omni_reference"
  | "first_last"
  | "smart_multi_frame"
  | "first"
  | "last"
  | "edit"
  | "extend";

/** 参考媒体的种类；只用于选图标、`accept` 与角色推断，不参与能力判定。 */
export type ReferenceKind = "image" | "video" | "audio";

/** 一条待加入的参考：`id` 是媒体版本 ID，`mediaType` 是 MIME 或裸种类。 */
export interface IncomingReference {
  id: string;
  /** MIME（`image/png`）或裸种类（`image`）；两种写法都要能判出种类。 */
  mediaType: string;
  /** 面向人的素材标签（上传时的文件名等）；缺省时按 `mediaType` 兜底。 */
  label?: string;
}

/** 该模式在当前模态下是否可用：模式名在 `MODE_ORDER` 内、必填角色未被禁用，多参考还要有可用参考角色。 */
function usableMode(modality: GenerationModality, mode: UiModeCapability): boolean {
  if (!MODE_ORDER.includes(mode.mode)) return false;
  const forbidden = FORBIDDEN_ROLES[modality];
  const required = REQUIRED_ROLES[mode.mode] ?? [];
  if (required.some((role) => forbidden.includes(role))) return false;
  if (mode.mode === "reference") {
    return mode.inputRoles.some(
      (entry) => entry.role.startsWith("reference_") && !forbidden.includes(entry.role),
    );
  }
  return true;
}

/** 单个 profile 里 composer 真的能提供的模式。 */
export function usableModesOf(capability: UiCapabilityProjection): UiModeCapability[] {
  return capability.modes.filter((mode) => usableMode(capability.modality, mode));
}

/** 可用性排序权重：把最好的一档带给整族，数字小的优先。 */
const AVAILABILITY_ORDER = { connected: 0, degraded: 1, unavailable: 2 } as const;

/** 某模态的模型族，按目录顺序返回（连接可用、rank 靠前的在前，排序在目录侧完成）。 */
export function modelFamilies(
  catalog: readonly CreationModelCatalogEntry[],
  modality: GenerationModality,
): ModelFamily[] {
  const families = new Map<string, ModelFamily>();
  for (const entry of catalog) {
    if (entry.capability.modality !== modality) continue;
    const existing = families.get(entry.familyId);
    if (existing) {
      existing.entries.push(entry);
      if (AVAILABILITY_ORDER[entry.availability] < AVAILABILITY_ORDER[existing.availability]) {
        existing.availability = entry.availability;
      }
    } else {
      families.set(entry.familyId, {
        id: entry.familyId,
        modality,
        deployment: entry.deployment,
        availability: entry.availability,
        recommended: entry.recommended,
        tierNotes: entry.tierNotes,
        entries: [entry],
        modes: [],
      });
    }
  }
  for (const family of families.values()) {
    // 先收集整族用得到的模式，再按 `MODE_ORDER` 排出展示顺序（不是目录里的出现顺序）。
    const modes = new Set(
      family.entries.flatMap((entry) => usableModesOf(entry.capability).map((mode) => mode.mode)),
    );
    family.modes = MODE_ORDER.filter((mode) => modes.has(mode));
  }
  return [...families.values()];
}

/** 某模态所有族可用模式的并集，按 `MODE_ORDER`。 */
export function modesForModality(
  catalog: readonly CreationModelCatalogEntry[],
  modality: GenerationModality,
): CreationGenerationMode[] {
  const modes = new Set(modelFamilies(catalog, modality).flatMap((family) => family.modes));
  return MODE_ORDER.filter((mode) => modes.has(mode));
}

/** 该族里服务 `mode` 的那个 profile；族不支持该模式时返回 null。 */
export function entryForMode(
  family: ModelFamily,
  mode: CreationGenerationMode,
): CreationModelCatalogEntry | null {
  return (
    family.entries.find((entry) =>
      usableModesOf(entry.capability).some((candidate) => candidate.mode === mode),
    ) ?? null
  );
}

/**
 * recipe 当前对应的族：pinned 且该 provider/model 还在目录里就用那一族，否则用第一个支持当前模式的族，
 * 再否则用第一族；一个族都没有时返回 null。
 */
export function familyForRecipe(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
): ModelFamily | null {
  const families = modelFamilies(catalog, recipe.modality);
  const selection = recipe.selection;
  if (selection.policy === "pinned") {
    const pinned = families.find((family) =>
      family.entries.some(
        (entry) =>
          entry.capability.providerId === selection.providerId &&
          entry.capability.modelName === selection.modelName,
      ),
    );
    if (pinned) return pinned;
  }
  return families.find((family) => family.modes.includes(recipe.mode)) ?? families[0] ?? null;
}

/**
 * composer 要渲染的能力投影：取「族里服务当前模式的 profile」，该模式没有 profile 时退到族里第一个；
 * 连族都没有时返回 null（调用方按无投影处理）。
 */
export function capabilityForRecipe(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
): UiCapabilityProjection | null {
  const family = familyForRecipe(catalog, recipe);
  if (!family) return null;
  return (entryForMode(family, recipe.mode) ?? family.entries[0])?.capability ?? null;
}

/** 在候选里挑第一个落在 `options` 内的值；都不在时取 `options[0]`（空集返回 undefined）。 */
function pick<T>(options: readonly T[], ...candidates: (T | undefined)[]): T | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined && options.includes(candidate)) return candidate;
  }
  return options[0];
}

/** `options` 里与 `wanted` 差值最小的那个；用于把非法时长吸附到最近的合法档。 */
function nearest(options: readonly number[], wanted: number): number | undefined {
  return [...options].sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))[0];
}

/**
 * 把输出块收敛到一个模式能力：合法的当前值原样保留，非法的先试模型族推荐值，再退到第一个合法值
 * （时长按最近档吸附）。经济模式在模式不支持时置成 `undefined`，是否删键由 `settle` 处理。
 */
export function conformOutput(
  recipe: GenerationRecipe,
  mode: UiModeCapability,
  recommended: CreationModelRecommendation,
): GenerationRecipe {
  const aspects = aspectOptionsFor(mode);
  const resolutions = resolutionOptionsFor(mode);
  if (recipe.modality === "image") {
    const image = recipe.output.image;
    return {
      ...recipe,
      output: {
        image: {
          ...image,
          aspect: pick(aspects, image.aspect, recommended.aspect) ?? image.aspect,
          resolution:
            pick(resolutions, image.resolution, recommended.resolution) ?? image.resolution,
        },
      },
    };
  }
  const video = recipe.output.video;
  const aspect = pick(aspects, video.aspect, recommended.aspect) ?? video.aspect;
  const resolution =
    pick(resolutions, video.resolution, recommended.resolution) ?? video.resolution;
  const durations =
    mode.resolutionDurations.find((entry) => entry.resolution === resolution)?.durationsSec ?? [];
  const durationSec = durations.includes(video.durationSec)
    ? video.durationSec
    : recommended.durationSec !== undefined && durations.includes(recommended.durationSec)
      ? recommended.durationSec
      : (nearest(durations, video.durationSec) ?? video.durationSec);
  return {
    ...recipe,
    controls: {
      ...recipe.controls,
      economyMode: recipe.controls.economyMode && mode.economyMode ? true : undefined,
    },
    output: {
      video: {
        ...video,
        aspect,
        resolution,
        durationSec,
        frameRatePolicy:
          pick(mode.frameRatePolicies, video.frameRatePolicy) ?? video.frameRatePolicy,
        audioIntent: audioControlState(mode.audioOutput, video.audioIntent).intent,
      },
    },
  };
}

/**
 * 把 recipe 钉到该族服务当前模式的 profile，并把输出块收敛到那个模式能力。
 * 族或模式不存在时原样返回（不做半套修改）。`economyMode` 收敛成 `undefined` 时把这个键删掉，而不是留
 * 一个 `economyMode: undefined`——两种写法都能过 schema，删键让序列化后的草稿不出现该字段。
 */
function settle(recipe: GenerationRecipe, family: ModelFamily): GenerationRecipe {
  const entry = entryForMode(family, recipe.mode);
  if (!entry) return recipe;
  const modeCapability = entry.capability.modes.find((mode) => mode.mode === recipe.mode);
  if (!modeCapability) return recipe;
  const pinned: GenerationRecipe = {
    ...recipe,
    selection: {
      policy: "pinned",
      providerId: entry.capability.providerId,
      modelName: entry.capability.modelName,
    },
  } as GenerationRecipe;
  const conformed = conformOutput(pinned, modeCapability, family.recommended);
  if (conformed.controls.economyMode === undefined) {
    const { economyMode: _drop, ...controls } = conformed.controls;
    return { ...conformed, controls } as GenerationRecipe;
  }
  return conformed;
}

/**
 * 一个输入的媒体种类：先看 label 前缀（上传时写入 MIME），再看角色；`edit_target` 是视频，
 * 其余未知角色按图片处理。
 */
export function referenceKindOf(
  input: Pick<GenerationRecipeInput, "role" | "label">,
): ReferenceKind {
  const label = input.label ?? "";
  if (label.startsWith("video")) return "video";
  if (label.startsWith("audio")) return "audio";
  if (label.startsWith("image")) return "image";
  switch (input.role) {
    case "reference_video":
    case "edit_target":
      return "video";
    case "reference_audio":
      return "audio";
    default:
      return "image";
  }
}

/** 按 MIME / 裸种类串判媒体种类；认不出的一律当图片。 */
export function referenceKindOfMedia(mediaType: string): ReferenceKind {
  if (mediaType.startsWith("video")) return "video";
  if (mediaType.startsWith("audio")) return "audio";
  return "image";
}

/** 某种类对应的通用参考角色（视频 → `reference_video`，音频 → `reference_audio`，其余图片）。 */
function referenceRoleFor(kind: ReferenceKind): GenerationInputRole {
  return kind === "video"
    ? "reference_video"
    : kind === "audio"
      ? "reference_audio"
      : "reference_image";
}

/**
 * 为新模式重新分配角色，保持顺序。不删输入：新模式接不下的输入保留一个能暴露到冲突与确认移除流程的
 * 角色（D-009）。同一版本的同一角色去重后保留先出现的那个。
 */
export function remapInputsForMode(
  inputs: readonly GenerationRecipeInput[],
  mode: CreationGenerationMode,
): GenerationRecipeInput[] {
  const ordered = [...inputs].sort((a, b) => a.ordinal - b.ordinal);
  if (mode === "text") return renumberReferenceInputs(ordered);
  const frameSlots: GenerationInputRole[] =
    mode === "first"
      ? ["first_frame"]
      : mode === "last"
        ? ["last_frame"]
        : mode === "first_last"
          ? ["first_frame", "last_frame"]
          : [];
  let editTaken = false;
  const remapped = ordered.map((input) => {
    const kind = referenceKindOf(input);
    let role: GenerationInputRole = referenceRoleFor(kind);
    if (kind === "image" && frameSlots.length > 0) {
      role = frameSlots.shift() ?? role;
    } else if ((mode === "edit" || mode === "extend") && kind === "video" && !editTaken) {
      role = "edit_target";
      editTaken = true;
    }
    return role === input.role ? input : { ...input, role };
  });
  // 同一版本的两条输入重映射后可能撞到 (version, role)：只留先出现的那条。
  const seen = new Set<string>();
  return renumberReferenceInputs(
    remapped.filter((input) => {
      const key = `${input.mediaVersionId}:${input.role}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
}

/**
 * 某个模态的推荐起始草稿：在 `initialGenerationRecipe` 之上套第一族的推荐值，并 `settle` 成合法组合
 * （没有目录时只返回初始草稿）。传了 `base` 就保留它的 prompt 与 controls——模态切换要保住用户写的东西。
 * 模式优先 `text`，族没有 `text` 就取族里第一个模式。
 */
export function recommendedRecipe(
  catalog: readonly CreationModelCatalogEntry[],
  modality: GenerationModality,
  base?: GenerationRecipe,
): GenerationRecipe {
  const fresh = initialGenerationRecipe(modality);
  const family = modelFamilies(catalog, modality)[0];
  const seeded: GenerationRecipe = base
    ? ({ ...fresh, prompt: base.prompt, controls: base.controls } as GenerationRecipe)
    : fresh;
  if (!family) return seeded;
  const mode = family.modes.includes("text") ? "text" : (family.modes[0] ?? seeded.mode);
  const recommended =
    seeded.modality === "video"
      ? ({
          ...seeded,
          mode,
          output: {
            video: {
              ...seeded.output.video,
              aspect: family.recommended.aspect,
              resolution: family.recommended.resolution,
              durationSec: family.recommended.durationSec ?? seeded.output.video.durationSec,
            },
          },
        } as GenerationRecipe)
      : ({
          ...seeded,
          mode,
          output: {
            image: {
              ...seeded.output.image,
              aspect: family.recommended.aspect,
              resolution: family.recommended.resolution,
            },
          },
        } as GenerationRecipe);
  return settle(recommended, family);
}

/**
 * 模态切换：参考原样带走并按新模式重映射，默认值跟随新模态的第一族；没有参考时只换新草稿。
 * 与 `retargetRecipeModality`（无目录路径）同一语义，两条路径不要只改一条。
 */
export function switchModality(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  modality: GenerationModality,
): GenerationRecipe {
  if (recipe.modality === modality) return recipe;
  const next = recommendedRecipe(catalog, modality, recipe);
  if (recipe.inputs.length === 0) return next;
  return applyMode(
    catalog,
    { ...next, inputs: recipe.inputs } as GenerationRecipe,
    inferModeForInputs(catalog, next, recipe.inputs),
  );
}

/**
 * 用户换模型族：模式仍受支持就保留，否则退到该族第一个模式并重映射参考；最后钉住并收敛输出块。
 * 族 id 不在目录里时原样返回。
 */
export function applyFamily(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  familyId: string,
): GenerationRecipe {
  const family = modelFamilies(catalog, recipe.modality).find((entry) => entry.id === familyId);
  if (!family) return recipe;
  const mode = family.modes.includes(recipe.mode) ? recipe.mode : (family.modes[0] ?? recipe.mode);
  const inputs = mode === recipe.mode ? recipe.inputs : remapInputsForMode(recipe.inputs, mode);
  return settle({ ...recipe, mode, inputs } as GenerationRecipe, family);
}

/**
 * 用户选创作路线：当前族支持就留在这一族，否则换到第一个支持该模式的族；参考按新模式重映射。
 * 没有族支持时仍然切模式（冲突留给 validate 与建议修法去暴露），不静默改回调用的入参。
 */
export function applyMode(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  mode: CreationGenerationMode,
): GenerationRecipe {
  const current = familyForRecipe(catalog, recipe);
  const family = current?.modes.includes(mode)
    ? current
    : modelFamilies(catalog, recipe.modality).find((candidate) => candidate.modes.includes(mode));
  const remapped = {
    ...recipe,
    mode,
    inputs: remapInputsForMode(recipe.inputs, mode),
  } as GenerationRecipe;
  return family ? settle(remapped, family) : remapped;
}

/** 视频模式菜单写回唯一配方：帧与参考角色仍由 `applyMode` 负责重映射。 */
export function applyVideoComposerRoute(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  route: VideoComposerRoute,
): GenerationRecipe {
  if (recipe.modality !== "video") return recipe;
  const mode: CreationGenerationMode =
    route === "omni_reference" || route === "smart_multi_frame" ? "reference" : route;
  const remapped = applyMode(catalog, recipe, mode);
  const { videoReferenceStrategy: _previousStrategy, ...controls } = remapped.controls;
  return {
    ...remapped,
    controls:
      route === "smart_multi_frame"
        ? { ...controls, videoReferenceStrategy: "smart_multi_frame" }
        : controls,
  } as GenerationRecipe;
}

/** 是否至少有一个视频 profile 声明了此菜单路线；智能多帧至少要能收两张 reference_image。 */
export function videoComposerRouteAvailable(
  catalog: readonly CreationModelCatalogEntry[],
  route: VideoComposerRoute,
): boolean {
  const requiredMode: CreationGenerationMode =
    route === "omni_reference" || route === "smart_multi_frame" ? "reference" : route;
  const entries = catalog.filter((entry) => entry.capability.modality === "video");
  if (route !== "smart_multi_frame") {
    return entries.some((entry) =>
      usableModesOf(entry.capability).some((mode) => mode.mode === requiredMode),
    );
  }
  return entries.some((entry) => {
    const reference = usableModesOf(entry.capability).find((mode) => mode.mode === "reference");
    const imageLimit = reference?.inputRoles.find((input) => input.role === "reference_image")?.max;
    return reference !== undefined && reference.maxMixedInputs >= 2 && (imageLimit ?? 0) >= 2;
  });
}

/** 从草稿得到视频模式菜单中的选择值；未显式保存策略的旧 reference 配方沿用全能参考语义。 */
export function videoComposerRouteOf(recipe: GenerationRecipe): VideoComposerRoute {
  if (recipe.modality !== "video") return "text";
  if (recipe.mode === "reference") {
    return recipe.controls.videoReferenceStrategy === "smart_multi_frame"
      ? "smart_multi_frame"
      : "omni_reference";
  }
  if (["text", "first", "last", "first_last", "edit", "extend"].includes(recipe.mode)) {
    return recipe.mode as VideoComposerRoute;
  }
  return "text";
}

/**
 * 给定参考集合，挑最合适的模式：有非图片参考优先 `reference` / `edit` / `extend`；一张图 → `first`；
 * 两张图 → `first_last`；多张图 → `reference`。候选都不可用时保持原模式。
 */
function inferModeForInputs(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  inputs: readonly GenerationRecipeInput[],
): CreationGenerationMode {
  const family = familyForRecipe(catalog, recipe);
  const available = family?.modes ?? modesForModality(catalog, recipe.modality);
  const kinds = inputs.map((input) => referenceKindOf(input));
  const images = kinds.filter((kind) => kind === "image").length;
  const others = kinds.length - images;
  if (kinds.length === 0) return available.includes("text") ? "text" : recipe.mode;
  const wanted: CreationGenerationMode[] =
    others > 0
      ? ["reference", "edit", "extend"]
      : images === 1
        ? ["first", "reference"]
        : images === 2
          ? ["first_last", "reference"]
          : ["reference"];
  return wanted.find((mode) => available.includes(mode)) ?? recipe.mode;
}

/**
 * 加入参考。给了 `slotRole`（用户点了某个帧槽）时输入就用那个角色，并替换该单槽位上的旧输入；
 * 没给时按新的参考集合推进到合适的模式（文生 → 首帧 → 首尾帧 → 多参考），角色跟着新模式走。
 *
 * `label` 记 MIME、`frozenHash` 先放 `client-pending:<id>` 占位——提交时由服务端按版本行重建（D-024）。
 * 目录为空时只加输入不改模式；帧模式在推进前先把空槽位填满。
 */
export function addReferences(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  items: readonly IncomingReference[],
  slotRole?: GenerationInputRole,
): GenerationRecipe {
  if (items.length === 0) return recipe;
  const ordered = [...recipe.inputs].sort((a, b) => a.ordinal - b.ordinal);
  const incoming: GenerationRecipeInput[] = items.map((item, index) => ({
    mediaVersionId: item.id,
    role: slotRole ?? referenceRoleFor(referenceKindOfMedia(item.mediaType)),
    ordinal: ordered.length + index,
    // 宿主给的标签优先（上传文件的文件名就是素材标签）；没给才退回 MIME。
    label: item.label ?? item.mediaType,
    frozenHash: `client-pending:${item.id}`,
  }));
  const singleSlot = slotRole && ["first_frame", "last_frame", "edit_target"].includes(slotRole);
  const kept = singleSlot ? ordered.filter((input) => input.role !== slotRole) : ordered;
  const identities = new Set(kept.map((input) => `${input.mediaVersionId}:${input.role}`));
  const merged = renumberReferenceInputs([
    ...kept,
    ...incoming.filter((input) => !identities.has(`${input.mediaVersionId}:${input.role}`)),
  ]);
  if (catalog.length === 0) return { ...recipe, inputs: merged } as GenerationRecipe;
  if (slotRole) {
    const family = familyForRecipe(catalog, recipe);
    const withInputs = { ...recipe, inputs: merged } as GenerationRecipe;
    return family ? settle(withInputs, family) : withInputs;
  }
  // 帧模式先把空槽位填满，再考虑推进：加第二张图时才可能切到首尾帧。
  const frameMode =
    recipe.mode === "first_last" || recipe.mode === "first" || recipe.mode === "last";
  const imageOnly = items.every((item) => referenceKindOfMedia(item.mediaType) === "image");
  if (frameMode && imageOnly) {
    const family = familyForRecipe(catalog, recipe);
    const nextMode =
      merged.filter((input) => referenceKindOf(input) === "image").length >= 2 &&
      recipe.mode !== "first_last" &&
      family?.modes.includes("first_last")
        ? "first_last"
        : recipe.mode;
    const probe = applyMode(catalog, { ...recipe, inputs: merged } as GenerationRecipe, nextMode);
    const capability = capabilityForRecipe(catalog, probe);
    const modeCapability = capability?.modes.find((mode) => mode.mode === probe.mode);
    const fits =
      modeCapability !== undefined && probe.inputs.length <= modeCapability.maxMixedInputs;
    if (fits) return probe;
  }
  // 用户已从模式菜单显式进入通用参考路线时，继续增加图片不应再被数量启发式切成首尾帧。
  if (recipe.modality === "video" && recipe.mode === "reference") {
    return applyMode(catalog, { ...recipe, inputs: merged } as GenerationRecipe, "reference");
  }
  const mode = inferModeForInputs(catalog, recipe, merged);
  return applyMode(catalog, { ...recipe, inputs: merged } as GenerationRecipe, mode);
}

/** 移除之后：模式/参考路线被清空时退回文生路线（族不支持 `text` 就保持原样）。 */
export function reconcileAfterRemoval(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
): GenerationRecipe {
  if (recipe.inputs.length > 0 || recipe.mode === "text") return recipe;
  const family = familyForRecipe(catalog, recipe);
  if (!family?.modes.includes("text")) return recipe;
  return applyMode(catalog, recipe, "text");
}

/** 当前模式要渲染的参考槽位方案；`pool.max === 0` 表示这个模式没有参考池。 */
export interface ReferenceSlotPlan {
  /** 固定的单槽位（帧 / 剪辑目标），按展示顺序。 */
  frames: GenerationInputRole[];
  /** 自由参考池：接受的种类 + 总容量（0 表示没有）。 */
  pool: { kinds: ReferenceKind[]; max: number };
}

/**
 * 从模式能力算槽位方案：帧槽位按固定顺序取 `first_frame` / `last_frame` / `edit_target` 中 `max > 0`
 * 的；池容量取 `maxMixedInputs` 与各 `reference_*` 角色 `max` 之和的较小值（两个上限都得守）。
 * 没有能力投影时返回空方案（`frames: []`、`max: 0`），组件据此不渲染参考舞台。
 */
export function referenceSlotPlan(mode: UiModeCapability | null): ReferenceSlotPlan {
  if (!mode) return { frames: [], pool: { kinds: [], max: 0 } };
  const frames = (["first_frame", "last_frame", "edit_target"] as const).filter((role) =>
    mode.inputRoles.some((entry) => entry.role === role && entry.max > 0),
  );
  const poolRoles = mode.inputRoles.filter((entry) => entry.role.startsWith("reference_"));
  const kinds = poolRoles.map((entry) =>
    entry.role === "reference_video"
      ? "video"
      : entry.role === "reference_audio"
        ? "audio"
        : "image",
  ) as ReferenceKind[];
  const max = Math.min(
    mode.maxMixedInputs,
    poolRoles.reduce((sum, entry) => sum + entry.max, 0),
  );
  return { frames: [...frames], pool: { kinds, max } };
}

/** 上传入口的 `accept` 属性：把种类拼成 `image/*,video/*`；空列表按只收图片处理。 */
export function acceptForKinds(kinds: readonly ReferenceKind[]): string {
  return (kinds.length > 0 ? kinds : (["image"] as ReferenceKind[]))
    .map((kind) => `${kind}/*`)
    .join(",");
}

/**
 * 从存储恢复的草稿可能钉着一个目录里已不存在的 profile，或早于一次 profile 变更。用户写下的与附加的
 * 内容全部保留；重新钉住并收敛到当前矩阵（模型没了就用该族的推荐值），参考仍按原集合推断模式。
 * 目录为空时原样返回。
 */
export function reconcileWithCatalog(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
): GenerationRecipe {
  if (catalog.length === 0) return recipe;
  const selection = recipe.selection;
  const pinnedKnown =
    selection.policy !== "pinned" ||
    catalog.some(
      (entry) =>
        entry.capability.providerId === selection.providerId &&
        entry.capability.modelName === selection.modelName,
    );
  const family = pinnedKnown ? familyForRecipe(catalog, recipe) : null;
  if (family?.modes.includes(recipe.mode)) return applyMode(catalog, recipe, recipe.mode);
  const base = recommendedRecipe(catalog, recipe.modality, recipe);
  if (recipe.inputs.length === 0) return base;
  return applyMode(
    catalog,
    { ...base, inputs: recipe.inputs } as GenerationRecipe,
    inferModeForInputs(catalog, base, recipe.inputs),
  );
}
