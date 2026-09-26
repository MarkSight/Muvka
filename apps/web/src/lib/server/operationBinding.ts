/**
 * 操作节点的统一模型绑定解析器（设计文档 D-003、D-015）。
 *
 * 解析顺序（命中即停）：子节点显式绑定 → 父工作流默认绑定 → 项目绑定 → 全局默认。
 * 每次命中都会先校验；绑定失效或被撤回时返回带原因的 `ProductionResult` 失败，绝不静默
 * 落到下一层——「悄悄换了模型」比直接报错难查得多。
 * 边界：只管部署绑定，不解析凭证、不解析默认模型。默认模型走 `defaultModels.ts` 那套入口
 * （全局 binding → 首个可用 provider），两套入口的层级不要互相借用。
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md §D-003
 */

import type { ProductionResult } from "@markartland/shared/creativePlan";
import { productionError, productionOk } from "@markartland/shared/creativePlan";
import {
  type DeploymentBinding,
  OPERATION_KINDS,
  type OperationKind,
  isLegacyOnlyKind,
} from "@markartland/shared/operationNode";
import { DeploymentBindingSchema } from "@markartland/shared/operationNode";

// ── 原生 H3 模式标识（新工作流，不是遗留 TTS/lipsync） ──────────────────────────────────────

/** H3 本地 FL2VA 模式：文生视频，同时产出原生音频。 */
export const FL2VA_MODE_ID = "fl2va" as const;

/** H3 本地 Ref2VA 模式：参考图生视频，同时产出原生音频。 */
export const REF2VA_MODE_ID = "ref2va" as const;

/** 新工作流已知的原生音画模式全集。 */
export const NATIVE_AV_MODES = [FL2VA_MODE_ID, REF2VA_MODE_ID] as const;
export type NativeAvMode = (typeof NATIVE_AV_MODES)[number];

/**
 * 参与新原生音画工作流的操作种类；只有这些种类能配 `NATIVE_AV_MODES`，且都不会被
 * `isLegacyOnlyKind` 判为遗留专用。
 */
export const NATIVE_AV_OPERATION_KINDS: readonly OperationKind[] = [
  "video.generate.native",
  "audio.reference",
];

// ── 查询抽象：可注入，解析器保持纯粹、可单测 ───────────────────────────────────────────────────

/**
 * 从持久化里取绑定的数据访问接口。
 *
 * 解析器只依赖这个接口、不直接碰数据库，因此能脱离真实库做单元测试。实现方负责按
 * `projectId` 做项目隔离。
 */
export interface BindingLookup {
  /**
   * 取操作节点所属父工作流的默认绑定。
   * 节点没有父工作流、或工作流没设默认绑定时返回 `null`。
   */
  getWorkflowDefault(operationNodeId: string): DeploymentBinding | null;

  /**
   * 取某个节点种类在当前项目的绑定。
   * 项目未配置时返回 `null`。
   */
  getProjectBinding(projectId: string, kind: OperationKind): DeploymentBinding | null;

  /**
   * 取某个节点种类的全局默认绑定。
   * 未配置全局默认时返回 `null`。
   */
  getGlobalDefault(kind: OperationKind): DeploymentBinding | null;

  /**
   * 校验绑定当下是否仍然可用。
   *
   * 检查面包括：`active` 标志、账号是否启用、能力是否被撤回、部署版本是否过期、健康度是否
   * 为 down。通过返回 `productionOk(true)`，否则返回带明确原因的 `productionError`
   * （例如 `reference_unavailable`、`stale_revision`）。
   */
  validateBinding(
    binding: DeploymentBinding,
    context?: ResolveExecutionBindingOptions,
  ): ProductionResult<true>;
}

// ── 解析器选项 ──────────────────────────────────────────────────────────────────

/** 解析一次执行绑定所需的上下文。 */
export interface ResolveExecutionBindingOptions {
  /** 操作所属项目；决定项目级绑定的查询范围，也是隔离边界。 */
  projectId: string;
  /** 要解析的语义操作种类。 */
  nodeKind: OperationKind;
  /** 操作节点 id，用于通过 `BindingLookup` 找父工作流的默认绑定。 */
  operationNodeId: string;
  /**
   * 可选的用途模式，用来收窄优先变体。给了之后解析器会把候选过滤到与该模式一致的绑定，
   * 不一致的直接判失败而不是跳过。
   */
  modeId?: string;
  /**
   * 子节点显式绑定：给了且校验通过就立刻取胜，不再查其他来源。
   */
  explicitBinding?: DeploymentBinding | null;
}

// ── 绑定解析器 ──────────────────────────────────────────────────────────────────

/**
 * 统一绑定解析器。
 *
 * 顺序：子节点显式 → 父工作流默认 → 项目绑定 → 全局默认。每个候选先校验再采纳；命中但失效
 * 或被撤回时返回带原因的失败，不会静默降级到下一层。
 */
export class BindingResolver {
  constructor(private readonly lookup: BindingLookup) {}

  /**
   * 遗留专用种类在「新上下文」里禁止自动解析：`isLegacyOnlyKind` 为真且没有显式绑定时直接
   * 失败。显式绑定是用户主动指定的，放行；自动解析则会凭空造出新的遗留任务，所以从第 2 到
   * 第 4 步全部挡掉。
   */
  private assertNotLegacyOnlyInNewContext(
    kind: OperationKind,
    context: ResolveExecutionBindingOptions,
  ): ProductionResult<true> {
    if (isLegacyOnlyKind(kind)) {
      // 显式绑定是用户主动设的，放行；自动解析（第 2 到第 4 步）挡掉，免得造出新的遗留任务。
      if (!context.explicitBinding) {
        return productionError(
          "reference_unavailable",
          `operation kind "${kind}" is restricted to legacy contexts and must not be auto-resolved`,
          { details: { nodeKind: kind, projectId: context.projectId } },
        );
      }
    }
    return productionOk(true);
  }

  /**
   * 校验原生音画种类与 `modeId` 的搭配，两个方向都查：原生音画种类只接受原生音画模式；
   * 反过来请求原生音画模式时，种类必须属于 `NATIVE_AV_OPERATION_KINDS`，或是早于该工作流的
   * 通用视频/音频种类。没传 `modeId` 时直接放行。
   */
  private assertNativeAvModeCompatibility(
    kind: OperationKind,
    modeId: string | undefined,
  ): ProductionResult<true> {
    if (!modeId) return productionOk(true);

    // 原生音画种类只能用原生音画模式
    if ((NATIVE_AV_OPERATION_KINDS as readonly OperationKind[]).includes(kind)) {
      if (!(NATIVE_AV_MODES as readonly string[]).includes(modeId)) {
        return productionError(
          "reference_unavailable",
          `native AV operation kind "${kind}" requires a native mode (${NATIVE_AV_MODES.join(", ")}), got "${modeId}"`,
          { details: { nodeKind: kind, modeId } },
        );
      }
    }

    // 反向：请求原生音画模式时，种类必须是原生音画种类或改造前的通用视频/音频种类
    if ((NATIVE_AV_MODES as readonly string[]).includes(modeId)) {
      const allowedForNative: readonly OperationKind[] = [
        ...NATIVE_AV_OPERATION_KINDS,
        "video.generate",
        "audio.reference",
      ];
      if (!(allowedForNative as readonly OperationKind[]).includes(kind)) {
        return productionError(
          "reference_unavailable",
          `mode "${modeId}" is not compatible with operation kind "${kind}"`,
          { details: { nodeKind: kind, modeId } },
        );
      }
    }

    return productionOk(true);
  }

  /**
   * 单条绑定的准入校验：schema 能解析、`active` 为真；请求了 `modeId` 时能力快照里的模式必须
   * 与之一致；最后交给 `BindingLookup.validateBinding` 查账号、能力、部署版本与健康度。
   * 前两项失败统一返回 `reference_unavailable`，细分原因留在 `validateBinding` 里。
   */
  private validate(
    binding: DeploymentBinding,
    context: ResolveExecutionBindingOptions,
  ): ProductionResult<true> {
    const parsed = DeploymentBindingSchema.safeParse(binding);
    if (!parsed.success || !binding.active)
      return productionError("reference_unavailable", "binding is invalid or inactive");
    if (context.modeId && binding.capabilitySnapshot.modeId !== context.modeId)
      return productionError(
        "reference_unavailable",
        "binding usage mode does not match requested mode",
      );
    return this.lookup.validateBinding(parsed.data, context);
  }

  /**
   * 按四级顺序解析一条操作要用的部署绑定。
   *
   * 顺序：1. 子节点显式绑定（最高） 2. 父工作流默认绑定 3. 项目级绑定 4. 全局默认（最低）。
   * 前置校验先跑：遗留专用种类禁止自动解析、原生音画模式要搭配正确。
   * 命中任一层的绑定校验失败就返回 `reference_unavailable` 并带上层次与校验原因，不会继续
   * 往下找；四层都没有绑定时同样返回这个 code，message 里带种类与项目。
   */
  resolveExecutionBinding(
    options: ResolveExecutionBindingOptions,
  ): ProductionResult<DeploymentBinding> {
    const { projectId, nodeKind, operationNodeId, explicitBinding } = options;

    // 前置校验：遗留专用种类不许自动解析，原生音画模式要搭配正确
    {
      const legacyCheck = this.assertNotLegacyOnlyInNewContext(nodeKind, options);
      if (!legacyCheck.ok) return legacyCheck;
    }
    {
      const compatCheck = this.assertNativeAvModeCompatibility(nodeKind, options.modeId);
      if (!compatCheck.ok) return compatCheck;
    }

    // 1. 子节点显式绑定：合法就直接返回，不再看其他来源
    if (explicitBinding) {
      const valid = this.validate(explicitBinding, options);
      if (!valid.ok) {
        return productionError(
          "reference_unavailable",
          "explicit binding is invalid or withdrawn",
          {
            details: {
              bindingId: explicitBinding.bindingId,
              validationCode: valid.code,
              validationMessage: valid.message,
              nodeKind,
            },
          },
        );
      }
      return productionOk(explicitBinding);
    }

    // 2. 父工作流默认绑定
    const workflowDefault = this.lookup.getWorkflowDefault(operationNodeId);
    if (workflowDefault) {
      const valid = this.validate(workflowDefault, options);
      if (!valid.ok) {
        return productionError(
          "reference_unavailable",
          "workflow default binding is invalid or withdrawn",
          {
            details: {
              bindingId: workflowDefault.bindingId,
              validationCode: valid.code,
              validationMessage: valid.message,
              nodeKind,
              operationNodeId,
            },
          },
        );
      }
      return productionOk(workflowDefault);
    }

    // 3. 项目级绑定
    const projectBinding = this.lookup.getProjectBinding(projectId, nodeKind);
    if (projectBinding) {
      const valid = this.validate(projectBinding, options);
      if (!valid.ok) {
        return productionError("reference_unavailable", "project binding is invalid or withdrawn", {
          details: {
            bindingId: projectBinding.bindingId,
            validationCode: valid.code,
            validationMessage: valid.message,
            nodeKind,
            projectId,
          },
        });
      }
      return productionOk(projectBinding);
    }

    // 4. 全局默认绑定
    const globalDefault = this.lookup.getGlobalDefault(nodeKind);
    if (globalDefault) {
      const valid = this.validate(globalDefault, options);
      if (!valid.ok) {
        return productionError(
          "reference_unavailable",
          "global default binding is invalid or withdrawn",
          {
            details: {
              bindingId: globalDefault.bindingId,
              validationCode: valid.code,
              validationMessage: valid.message,
              nodeKind,
            },
          },
        );
      }
      return productionOk(globalDefault);
    }

    // 四层都没找到
    return productionError(
      "reference_unavailable",
      `no binding found for operation kind "${nodeKind}" in project "${projectId}"`,
      {
        details: { nodeKind, projectId },
      },
    );
  }

  /**
   * 生成绑定的冻结副本：保留原修订号，把冻结时刻（毫秒时间戳，`Date.now()` 口径）写进能力
   * 快照，再深冻结。副本先过一遍 `DeploymentBindingSchema` 保证结构合法，`structuredClone`
   * 保证与原对象不共享引用。
   */
  freezeBindingSnapshot(binding: DeploymentBinding): DeploymentBinding {
    const frozen: DeploymentBinding = {
      ...binding,
      revision: binding.revision,
      capabilitySnapshot: {
        ...binding.capabilitySnapshot,
        frozenAtMs: Date.now(),
      },
    };
    return deepFreeze(DeploymentBindingSchema.parse(structuredClone(frozen)));
  }

  /**
   * 只看 `active` 标志的便宜守卫；要判完整准入（账号、能力、版本、健康度）请用
   * `BindingLookup.validateBinding`。
   */
  isBindingActive(binding: DeploymentBinding): boolean {
    return binding.active;
  }
}
/** 递归冻结整棵 JSON 快照（含嵌套的 provider 元数据）；原始值原样返回。 */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
