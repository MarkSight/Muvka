/**
 * 素材准备与验收（F-04，contracts.md PORTS: F）：把 `MaterialManifest` 翻成模型能消费的
 * `MaterialRequest`（提示词 + 语义角色），并给出接料用的锚点。
 *
 * 边界：不排队、不注册 worker、不直接触发生成。`prepareMaterial` 是 PORTS: F 的入口，
 * 由 E-06 worker 消费。
 * 遗留：验收侧（{@link acceptGeneratedMaterial}）只按 `candidateId` 算一个确定性锚点 id——
 * 不校验媒体、不算内容 hash、不落库，测试也只断言 id 的确定性；`plan` 参数当前未被读取。
 */

import {
  type CreativePlan,
  type MaterialManifest,
  type MaterialRef,
  type OperationRecord,
  type ProductionResult,
  productionError,
  productionOk,
} from "@markartland/shared";

// ── 类型 ─────────────────────────────────────────────────────────────────────

/** 由 manifest 里一条素材翻出的生成请求。 */
export interface MaterialRequest {
  /** 素材的语义角色，取自 manifest，如 `"identity"`、`"style"`、`"scene"`。 */
  semanticRole: string;
  /** 交给模型的提示词。 */
  prompt: string;
  /** 对齐到计划锚点后的锚点 id；manifest 里的引用解析不出来时缺省。 */
  anchorId?: string;
}

/** 一次素材准备的结果。 */
export interface MaterialPreparationResult {
  /** 已按 `order` 排好序、可直接提交给模型的素材请求。 */
  requestedMaterials: MaterialRequest[];
}

// ── 素材提示词 ──────────────────────────────────────────────────────────────────

/**
 * 按语义角色、计划上下文和锚点部件拼一条素材提示词。
 *
 * 提示词描述的是要生成的视觉参考本身，不是电影画面的一帧，所以刻意写得短、只含引用要点。
 * 锚点按 `subjectIds[0]` 匹配计划的锚点 id 或资产 id，只看第一个引用；匹配不上就只写角色与
 * 计划目标。拼接出来的串是英文提示词模板，属于契约内容，不随注释语言改动。
 */
function buildMaterialPrompt(material: MaterialRef, plan: CreativePlan): string {
  const anchor = plan.anchors.find(
    (a) => a.id === material.subjectIds[0] || a.assetId === material.subjectIds[0],
  );
  const anchorParts: string[] = [];

  if (anchor) {
    if (anchor.immutableParts.length > 0) {
      anchorParts.push(`immutable: ${anchor.immutableParts.join(", ")}`);
    }
    if (anchor.mutableParts.length > 0) {
      anchorParts.push(`mutable: ${anchor.mutableParts.join(", ")}`);
    }
  }

  const parts: string[] = [`Generate ${material.semanticRole} reference material`];

  if (anchorParts.length > 0) {
    parts.push(`with constraints: ${anchorParts.join("; ")}`);
  }

  if (plan.brief.goal) {
    parts.push(`for project goal: ${plan.brief.goal}`);
  }

  if (plan.brief.contentLocale) {
    parts.push(`locale: ${plan.brief.contentLocale}`);
  }

  return parts.join(". ");
}

/**
 * 算一个稳定的内存哈希，形如 `mat_xxxxxxxx`。
 * 是 FNV 风格的非加密哈希，只用于同一进程内的比较；权威内容 hash 归资产库所有，
 * 不要拿它当媒体身份。
 */
function computeStableHash(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    const char = input.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0; // 截成 32 位整数。
  }
  return `mat_${Math.abs(hash).toString(16).padStart(8, "0")}`;
}

// ── 对外接口 ─────────────────────────────────────────────────────────────────

/**
 * 为一个生成操作准备素材请求列表。
 *
 * 前置条件：操作处于 `registered`、`queued` 或 `running`；manifest 至少有一条素材
 * （空 manifest 意味着规划器什么都没解析出来，是输入错误，不是零素材路径）；每条素材的
 * `subjectIds` 必须能对上计划锚点——规划器给的摘要用资产 id，计划产出的 manifest 用锚点 id，
 * 两种写法都在这里解析，输出统一归一成锚点 id。
 *
 * 输出按 `order` 升序稳定排序，保证同一 manifest 每次得到同样的顺序；不做去重，
 * manifest 里的重复素材会各自产出一条请求。
 * 失败语义：状态或 manifest 不合法返回 `invalid_input`；引用了计划里不存在的锚点返回
 * `reference_unavailable`（可重试，等锚点补齐）。
 */
export function prepareMaterial(
  operation: OperationRecord,
  plan: CreativePlan,
  manifest: MaterialManifest,
): ProductionResult<MaterialPreparationResult> {
  // 操作已终态就不该再准备素材。
  if (
    operation.state !== "registered" &&
    operation.state !== "queued" &&
    operation.state !== "running"
  ) {
    return productionError(
      "invalid_input",
      `operation is in state "${operation.state}"; material preparation requires registered, queued, or running state`,
      {
        recoverable: false,
        details: {
          operationKey: operation.operationKey,
          state: operation.state,
        },
      },
    );
  }

  // manifest 至少要有一条素材：空意味着规划器没解析出东西，是输入错误。
  if (manifest.materials.length === 0) {
    return productionError(
      "invalid_input",
      "material manifest must contain at least one material entry",
      {
        recoverable: false,
        details: { manifestId: manifest.manifestId },
      },
    );
  }

  // 两种引用写法都要认，输出统一成锚点 id 交给下游编译提示词。
  const anchorIds = new Set(plan.anchors.map((a) => a.id));
  const anchorIdsByAssetId = new Map(plan.anchors.map((a) => [a.assetId, a.id]));
  for (const material of manifest.materials) {
    const referencedAnchorIds = material.subjectIds.filter(
      (id) => anchorIds.has(id) || anchorIdsByAssetId.has(id),
    );
    // 没有 subjectIds 的素材不算引用错误；引用了但一条都对不上才算。
    if (material.subjectIds.length > 0 && referencedAnchorIds.length === 0) {
      return productionError(
        "reference_unavailable",
        `material "${material.materialId}" references unknown anchors`,
        {
          recoverable: true,
          details: {
            materialId: material.materialId,
            subjectIds: material.subjectIds,
          },
        },
      );
    }
  }

  const sorted = [...manifest.materials].sort((a, b) => a.order - b.order);

  const requestedMaterials: MaterialRequest[] = sorted.map((material) => {
    const prompt = buildMaterialPrompt(material, plan);
    // 取第一条能对上的引用，与提示词构建用同一个匹配口径。
    const referencedSubject = material.subjectIds.find(
      (id) => anchorIds.has(id) || anchorIdsByAssetId.has(id),
    );
    return {
      semanticRole: material.semanticRole,
      prompt,
      anchorId: referencedSubject
        ? (anchorIdsByAssetId.get(referencedSubject) ?? referencedSubject)
        : undefined,
    };
  });

  return productionOk({ requestedMaterials });
}

/**
 * 验收一条生成的素材候选，返回为它新建的锚点 id。
 *
 * 只做一件事：用 `candidateId` 算确定性 id，形如 `anc_gen_<candidateId>_<hash>`——
 * 同一候选重复调用得到同一个锚点，不同候选不会撞号。`candidateId` 为空或全空白返回
 * `invalid_input`。
 * 未实现：不校验媒体格式与尺寸、不算媒体内容 hash、不把锚点写进计划，`plan` 参数因此
 * 目前没被读取；接入真实资产库前不要假定验收已经发生。
 */
export function acceptGeneratedMaterial(
  candidateId: string,
  plan: CreativePlan,
): ProductionResult<{ anchorId: string }> {
  if (!candidateId || candidateId.trim().length === 0) {
    return productionError("invalid_input", "candidateId must be non-empty", {
      recoverable: false,
      details: { candidateId },
    });
  }

  const hash = computeStableHash(candidateId);
  const anchorId = `anc_gen_${candidateId}_${hash}`;

  // 真实实现还要做四件事：校验媒体格式/尺寸可读、算媒体内容 hash、把锚点写进计划、返回锚点 id。
  // 当前只返回 id，调用方不要据此认为候选已通过校验。

  return productionOk({ anchorId });
}
