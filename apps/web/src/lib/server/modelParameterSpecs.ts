/**
 * 模型专属参数的服务端规格解析：目录、首页校验 / 提交、制作页与 `tracks/generate` 的唯一入口。
 *
 * 数据通道：调用方给出 provider id 与模型名 → 经 `findVisibleProviderDefinition` 按可见定义取
 * `ModelDef.parameters` → 共享校验器（`@muvka/shared` 的 `modelParameters`）裁决。
 * 边界：本模块不落库、不读凭证；定义或模型不可见一律返回 `null`，调用方按「全部键未声明」处理，
 * 不向客户端暴露「存在但不可见」。个人声明式定义恒无参数（规则见设计 D-1202），所以只有内置定义命中。
 */
import type { MuvkaDb } from "@muvka/db";
import {
  type AppliedModelParameter,
  type GenerationCapabilityConflict,
  type GenerationRecipe,
  type ModelParameterSpec,
  appliedModelParameters,
  generationCapabilityConflict,
  validateModelParameterValues,
} from "@muvka/shared";
import { resolveOwnerIdForProject } from "./providerConfigResolution";
import { findVisibleProviderDefinition } from "./providerDefinitions";

/**
 * 解析一个模型对 owner 可见的参数规格（含 `evidence`，只给服务端用）。
 *
 * 定义不可见、模型不存在或不是图片 / 视频模型返回 `null`；模型存在但未声明返回 `[]`。
 */
export function resolveModelParameterSpecs(
  db: MuvkaDb,
  ownerUserId: string | null,
  providerId: string,
  modelName: string,
): ModelParameterSpec[] | null {
  const def = findVisibleProviderDefinition(db, ownerUserId, providerId);
  if (!def) return null;
  const model = def.models.find(
    (candidate) =>
      (candidate.kind === "image" || candidate.kind === "video") &&
      candidate.modelName === modelName,
  );
  if (!model || (model.kind !== "image" && model.kind !== "video")) return null;
  return model.parameters ?? [];
}

/** 制作页场景：owner 由项目推导，其余同 {@link resolveModelParameterSpecs}。 */
export function resolveModelParameterSpecsForProject(
  db: MuvkaDb,
  projectId: string,
  providerId: string,
  modelName: string,
): ModelParameterSpec[] | null {
  return resolveModelParameterSpecs(
    db,
    resolveOwnerIdForProject(db, projectId),
    providerId,
    modelName,
  );
}

/** 按 provider id 与模型名取规格的解析函数；提交命令与路由之间用它传递同一份解析口径。 */
export type ModelParameterSpecResolver = (
  providerId: string,
  modelName: string,
) => ModelParameterSpec[] | null;

/** 为已鉴权用户构造首页口径的解析函数。 */
export function modelParameterSpecResolverForUser(
  db: MuvkaDb,
  userId: string,
): ModelParameterSpecResolver {
  return (providerId, modelName) => resolveModelParameterSpecs(db, userId, providerId, modelName);
}

/** 配方是否请求原生音轨；只有视频配方且意图为 native 才算。 */
function recipeRequestsNativeAudio(recipe: GenerationRecipe): boolean {
  return recipe.modality === "video" && recipe.output.video.audioIntent === "native";
}

/**
 * 校验配方里的 `modelParameters`，返回字段级冲突（空数组 = 通过或没有参数）。
 *
 * 没有钉住模型却带参数时不在这里判：配方结构校验已拒 `model_parameters_require_pinned_model`。
 * 解析函数返回 `null`（模型不可见）时，所有键按 `model_parameter_unknown` 拒绝。
 */
export function recipeModelParameterConflicts(
  recipe: GenerationRecipe,
  resolveSpecs: ModelParameterSpecResolver,
): GenerationCapabilityConflict[] {
  const values = recipe.modelParameters;
  if (!values || Object.keys(values).length === 0) return [];
  if (recipe.selection.policy !== "pinned") return [];
  const specs = resolveSpecs(recipe.selection.providerId, recipe.selection.modelName);
  return validateModelParameterValues({
    values,
    specs: specs ?? [],
    mode: recipe.mode,
    nativeAudio: recipeRequestsNativeAudio(recipe),
  }).map((conflict) =>
    generationCapabilityConflict(conflict.code, conflict.path, {
      ...(conflict.actual !== undefined ? { actual: conflict.actual } : {}),
      ...(conflict.allowed ? { allowed: conflict.allowed } : {}),
    }),
  );
}

/**
 * 校验后冻结配方参数：按 `key` 排序、带线上键名；没有参数时返回空数组（调用方不写键）。
 * 调用方必须先通过 {@link recipeModelParameterConflicts}。
 */
export function freezeRecipeModelParameters(
  recipe: GenerationRecipe,
  resolveSpecs: ModelParameterSpecResolver,
): AppliedModelParameter[] {
  const values = recipe.modelParameters;
  if (!values || Object.keys(values).length === 0) return [];
  if (recipe.selection.policy !== "pinned") return [];
  const specs = resolveSpecs(recipe.selection.providerId, recipe.selection.modelName) ?? [];
  return appliedModelParameters(values, specs);
}

/**
 * 制作页 / 轨道生成：没有生成模式，`mode` 固定为 null（带 `modes` 的规格一律判模式不支持）；
 * `nativeAudio` 取模型是否支持原生音轨，编译后是否真有原生音轨由 worker 再裁决。
 */
export function trackModelParameterConflicts(
  values: Record<string, string | number | boolean>,
  specs: readonly ModelParameterSpec[] | null,
  nativeAudio: boolean,
): GenerationCapabilityConflict[] {
  return validateModelParameterValues({
    values,
    specs: specs ?? [],
    mode: null,
    nativeAudio,
  }).map((conflict) =>
    generationCapabilityConflict(conflict.code, conflict.path, {
      ...(conflict.actual !== undefined ? { actual: conflict.actual } : {}),
      ...(conflict.allowed ? { allowed: conflict.allowed } : {}),
    }),
  );
}
