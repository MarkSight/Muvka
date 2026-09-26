/**
 * 操作编译器：把一次操作的全部输入冻结成 `PreparedInvocation`，之后执行器照这份载荷发出去。
 *
 * 编译流水线（设计文档 D-004.1）：
 *   1. 收集业务语义与引用修订号
 *   2. 冻结执行模型绑定
 *   3. 把能力约束应用到输入计划
 *   4. 用模型专属格式化器拼提示词
 *   5. schema 与语义校验
 *   6. 保存 `PreparedInvocation`
 *   7. 发送同一份已备好的载荷
 * 第 1～6 步都是确定性的纯函数，第 7 步归执行器；本模块不读库、不发请求。
 * 不变量：同一输入必得同一 `fingerprint`（指纹用于缓存、幂等与结果比对），但 `preparedId`
 * 每次都不同——需要标识时用指纹，不要用 id 做去重键。
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md §D-004
 */

import { deepFreeze } from "./operationBinding";

import { createHash, randomUUID } from "node:crypto";
import type { ProductionResult } from "@markartland/shared/creativePlan";
import { productionError, productionOk } from "@markartland/shared/creativePlan";
import type {
  DeploymentBinding,
  OperationNode,
  PreparedInvocation,
} from "@markartland/shared/operationNode";
import { PreparedInvocationSchema } from "@markartland/shared/operationNode";
import type { MaterialRef } from "@markartland/shared/productionMedia";
import { canonicalSnapshotJson, defaultStableHash } from "@markartland/shared/productionMedia";

// ── 编译输入 ───────────────────────────────────────────────────────────────────

/**
 * 编译一次操作所需的全部输入。
 *
 * 凡影响输出的字段都必须显式传入；编译器不查库、不调其他服务。原生音画操作（H3/Seedance
 * 合并生成）共用这套结构：音频引用由 `materialRefs` 里 `semanticRole` 为 `audio_reference` 的
 * 条目携带，从视频参考里提取的音轨用 `video_reference_audio_track` 角色。字段以
 * `MaterialRefSchema` 为准（`.strict()`，没有 `audioTrackRef`），独立的参考音频素材与图片、
 * 视频素材一起在解析步骤里处理。
 */
export interface CompileInput {
  /** 被编译的操作节点。 */
  node: OperationNode;
  /** 已解析并校验过的部署绑定；编译器不再重复校验。 */
  binding: DeploymentBinding;
  /** 本次操作产出的目标对象（分镜、资产、轨道等）。 */
  target: {
    kind: string;
    id: string;
    revision: number;
  };
  /** 要发给 provider 的提示词正文。 */
  promptText: string;
  /** 可选的负向提示词。 */
  negativePromptText?: string;
  /** 用户对提示词的改动；编译器不会覆盖它。 */
  userEdits?: string;
  /** 内容语言，BCP-47 标签。 */
  contentLocale?: string;
  /**
   * 本次编译依据的语义意图文档修订号散列，是意图级缓存的锚点。
   */
  semanticRevisionHash: string;
  /**
   * 要带进调用的素材引用；编译过程中会去重（去重键含 `materialId`、`revision`、
   * `semanticRole`、`order` 四项）。
   *
   * 原生音画操作中音频引用用 `audio_reference` 角色，从视频参考里提取的音轨用
   * `video_reference_audio_track` 角色。
   * 编译器保证音频素材与图片/视频素材一起被解析，从而进入素材快照与指纹。
   */
  materialRefs?: MaterialRef[];
  /** 目标模型/provider 的任意参数。 */
  params?: Record<string, unknown>;
  /** 本次编译对应的尝试 id。 */
  attemptId: string;
  /**
   * 是否为原生音画合并生成（H3 FL2VA/Ref2VA 或 Seedance）。为真时 Ref2VA 档位要求
   * `materialRefs` 里必须有音频参考素材。
   */
  isNativeAudioVideo?: boolean;
}

// ── compileOperation ───────────────────────────────────────────────────────

/**
 * 把一次操作编译成冻结的 `PreparedInvocation`。
 *
 * 本函数内部的步骤：
 * 1. 从目标与输入里解析素材引用
 * 2. 组装带内容散列与顺序的素材快照
 * 3. 组装含用户改动的提示词载荷
 * 4. 组装模型绑定快照
 * 5. 生成覆盖全部输入的确定性指纹
 * 6. 按 schema 校验结果
 *
 * 失败语义：只在校验失败时返回 `invalid_input`（`details.issues` 最多带前 10 条），其余情况
 * 都返回冻结后的调用载荷。返回的是深冻结副本，调用方改它不会影响编译结果。
 */
export function compileOperation(input: CompileInput): ProductionResult<PreparedInvocation> {
  const {
    node,
    binding,
    target,
    promptText,
    negativePromptText,
    userEdits,
    contentLocale,
    semanticRevisionHash,
    materialRefs,
    params,
    attemptId,
    isNativeAudioVideo,
  } = input;

  // ---- 1. 解析素材引用 ----
  // 音频素材（`audio_reference`、`video_reference_audio_track` 两种角色）与图片、视频素材
  // 一起解析，才能进入素材快照与指纹。
  const resolvedMaterials = resolveMaterialInputs(target, materialRefs ?? []);

  // ---- 2. 组装素材快照 ----
  const materialSnapshot = resolvedMaterials.map((m, index) => ({
    materialId: m.materialId,
    contentHash: m.contentHash ?? "",
    order: m.order ?? index,
  }));

  // ---- 3. 组装提示词载荷 ----
  const promptPayload: Record<string, unknown> = {
    prompt: promptText,
    ...(negativePromptText ? { negativePrompt: negativePromptText } : {}),
    ...(userEdits ? { userEdits } : {}),
    // 原生音画标志留在提示词载荷里，模型专属格式化器据此选模板（FL2VA、Ref2VA、
    // Seedance 文生/参考等）。
    ...(isNativeAudioVideo ? { isNativeAudioVideo: true } : {}),
  };

  // ---- 4. 组装模型绑定快照 ----
  const modelBindingSnapshot: Record<string, unknown> = {
    bindingId: binding.bindingId,
    variantId: binding.variantId,
    endpointId: binding.endpointId,
    deploymentVersion: binding.deploymentVersion,
    serviceFamily: binding.serviceFamily,
    revision: binding.revision,
    capabilitySnapshot: binding.capabilitySnapshot,
    reproducibility: binding.reproducibility,
  };

  // ---- 5. 生成指纹 ----
  // 指纹覆盖音频参考素材的散列与原生音画标志：音频输入变了，调用身份也要变，否则缓存会
  // 把两次不同的生成当成同一次。
  const fingerprint = generateFingerprint({
    semanticRevisionHash,
    materialSnapshot,
    modelBindingSnapshot,
    promptPayload,
    contentLocale,
    params,
    nodeSnapshot: node,
    targetSnapshot: target,
    materialRefs: resolvedMaterials,
    isNativeAudioVideo,
  });

  // ---- 6. 组装调用载荷 ----
  const preparedId = `prep_${randomUUID()}`;
  const nowMs = Date.now();

  const invocation: PreparedInvocation = {
    preparedId,
    attemptId,
    fingerprint,
    semanticRevisionHash,
    modelBindingSnapshot,
    materialSnapshot,
    promptPayload,
    params: params ?? {},
    nodeSnapshot: { ...node },
    targetSnapshot: { ...target },
    materialRefs: resolvedMaterials.map((ref) => ({ ...ref })),
    contentLocale: contentLocale ?? null,
    // 编译器版本 3 对应 E04 新流水线：版本 2 是最初的 D-004 编译器，版本 3 增加了原生音画
    // 合并生成、音频素材解析与音频指纹覆盖。老载荷按版本号区分。
    schemaVersion: 3,
    createdAtMs: nowMs,
  };

  // ---- 按 schema 校验 ----
  const parsed = PreparedInvocationSchema.safeParse(invocation);
  if (!parsed.success) {
    // 只回传前 10 条 issue，避免把整份 zod 报错塞进错误详情
    return productionError("invalid_input", "prepared invocation schema validation failed", {
      details: {
        issues: parsed.error.issues.slice(0, 10).map((i) => ({
          path: i.path,
          message: i.message,
        })),
      },
    });
  }

  return productionOk(deepFreeze(structuredClone(parsed.data)));
}

// ── resolveMaterialInputs ──────────────────────────────────────────────────

/**
 * 解析并去重素材引用：去重键是 `materialId`、`revision`、`semanticRole`、`order` 四项的组合，
 * 不是只按 `materialId`——同一素材的不同修订或不同语义角色各留一条，原始数组顺序保持不变。
 * 音频引用（`audio_reference`）与从视频参考里提取的音轨（`video_reference_audio_track`）也在
 * 这里一起解析；它们进入素材快照与指纹后，改音频输入会得到不同的调用身份。
 *
 * 入参 `target` 目前不参与计算，只在签名里保留位置。
 *
 * @param materialRefs 待解析的素材引用；空数组直接返回空数组
 */
export function resolveMaterialInputs(
  target: CompileInput["target"],
  materialRefs: MaterialRef[],
): MaterialRef[] {
  if (materialRefs.length === 0) return [];

  const seen = new Set<string>();
  const result: MaterialRef[] = [];

  for (const ref of materialRefs) {
    const key = JSON.stringify([ref.materialId, ref.revision, ref.semanticRole, ref.order]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }

  return result;
}

/**
 * 只留下与音频有关的素材引用：独立音频片段（`semanticRole` 为 `audio_reference`）和视频引用
 * 自带的音轨（`video_reference_audio_track`）。
 * H3/Seedance 编译器用它把音频输入单独接进 provider 载荷，与图片/视频输入分开处理。
 *
 * @param materialRefs 完整素材引用列表
 */
export function resolveAudioMaterialRefs(materialRefs: MaterialRef[]): MaterialRef[] {
  return materialRefs.filter(
    (ref) =>
      ref.semanticRole === "audio_reference" || ref.semanticRole === "video_reference_audio_track",
  );
}

// ── 指纹 ─────────────────────────────────────────────────────────────────────

/** {@link generateFingerprint} 的输入；都是调用身份的一部分，任何一项变化都会换指纹。 */
export interface FingerprintInput {
  nodeSnapshot?: OperationNode;
  targetSnapshot?: CompileInput["target"];
  materialRefs?: MaterialRef[];
  /** 语义意图文档的散列。 */
  semanticRevisionHash: string;
  /** 带内容散列的有序素材快照。 */
  materialSnapshot: PreparedInvocation["materialSnapshot"];
  /** 已解析模型绑定的快照。 */
  modelBindingSnapshot: Record<string, unknown>;
  /** 发给 provider 的提示词载荷。 */
  promptPayload: Record<string, unknown>;
  /** BCP-47 内容语言；缺省按 `null` 参与序列化。 */
  contentLocale?: string;
  /** 额外的模型/provider 参数。 */
  params?: Record<string, unknown>;
  /**
   * 是否为原生音画合并生成。为真时音频参考素材的散列会计入指纹，H3（FL2VA/Ref2VA）与
   * Seedance 合并输出都走这个标志。
   */
  isNativeAudioVideo?: boolean;
}

/**
 * 生成覆盖全部影响 provider 输出的输入的确定性指纹。
 *
 * 覆盖范围：语义修订散列（意图文档版本）、素材散列与顺序（含原生音画的音频参考素材）、模型
 * 绑定身份（模型 + 部署）、档位与编译器版本戳、提示词载荷（编译后的文本与用户改动）、内容
 * 语言与参数、原生音画标志与音频参考素材散列（E04）。
 * 序列化用本地 `stable` 递归排序对象键，再取 `node:crypto` 的 sha256；空值分别归一为
 * `null`/`{}`/`undefined`，保证等价输入得到同一字符串。返回值是 `fp_` 前缀的十六进制摘要。
 *
 * @param input 所有与指纹相关的输入
 */
export function generateFingerprint(input: FingerprintInput): string {
  const {
    semanticRevisionHash,
    materialSnapshot,
    modelBindingSnapshot,
    promptPayload,
    contentLocale,
    params,
    isNativeAudioVideo,
  } = input;

  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, child]) => [key, stable(child)]),
      );
    return value;
  };

  // 收集音频参考素材的散列进指纹：取 `audio_reference` 与 `video_reference_audio_track`
  // 两类角色上非空的 contentHash。
  const audioRefHashes = (input.materialRefs ?? [])
    .filter(
      (ref) =>
        ref.semanticRole === "audio_reference" ||
        ref.semanticRole === "video_reference_audio_track",
    )
    .map((ref) => ref.contentHash ?? "")
    .filter((h): h is string => h.length > 0);

  const canonical = JSON.stringify(
    stable({
      ...input,
      contentLocale: contentLocale ?? null,
      params: params ?? {},
      isNativeAudioVideo: isNativeAudioVideo === true ? true : undefined,
      audioRefHashes: audioRefHashes.length > 0 ? audioRefHashes : undefined,
      // 编译器版本 3 对应 E04 新流水线；版本 2 是最初的 D-004 编译器
      compilerVersion: 3,
    }),
  );
  return `fp_${createHash("sha256").update(canonical).digest("hex")}`;
}
