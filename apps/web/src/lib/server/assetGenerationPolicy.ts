/**
 * 资产生成的准入策略：决定这次生成带哪些参考材料，以及是否可以替换身份。
 *
 * 数据通道：资产生成路由 / 连续性编译 / worker → 本模块 → 返回材料清单（MaterialManifest）与语义角色。
 * 边界：纯准入判定——不分发任务、不改选定候选、不调用 provider。
 * 不变量：
 *   1. `replace_identity` 必须带 `confirmed`，且确认时的候选必须仍是当前选中候选（防止确认后被换掉）。
 *   2. 文本材料只在资产的 visualSpec 可用时产出；不可用就失败，不拿旧事实凑数。
 */

import { createHash } from "node:crypto";
import {
  type AssetStructured,
  type AssetVisualSpec,
  type MaterialManifest,
  type MaterialSemanticRole,
  canonicalJsonStringify,
  readAssetVisualSpec,
  validateMaterialManifest,
} from "@markartland/shared";

/** 生成模式：首次生成、保留身份（以现有形象为参考）、替换身份（重做形象）。 */
export type AssetGenerationMode = "initial" | "preserve_identity" | "replace_identity";

/** 资产当前规范形象的引用：候选 id、内容 hash 与可选修订号。 */
export interface AssetCanonicalImage {
  /** 当前选中候选 id；null 表示只有内容 hash、没有候选行（例如历史数据）。 */
  candidateId: string | null;
  /** 候选文件内容 hash；null 表示拿不到内容，无法作为参考。 */
  contentHash: string | null;
  /** 候选修订号，参与材料引用；缺省表示不指定修订。 */
  revision?: number;
}

/** 准入输入：资产本身、当前规范形象、请求模式，以及替换身份的确认信息。 */
export interface AssetGenerationPolicyInput {
  asset: {
    id: string;
    type: "character" | "scene" | "prop";
    structured?: AssetStructured;
  };
  canonicalImage?: AssetCanonicalImage | null;
  /** 调用方显式要求的模式；缺省由是否存在 canonicalImage 推断。 */
  requestedMode?: "preserve_identity" | "replace_identity";
  /** 替换身份的确认标记，必须显式为 true 才放行。 */
  confirmed?: unknown;
  /** 发起替换身份时用户看到的选中候选；与当前候选不一致则拒绝。 */
  expectedSelectedCandidateId?: string | null;
}

/** 准入结果：模式、材料清单、语义角色，以及文本证据（仅文本材料时）。 */
export interface AssetGenerationPlan {
  mode: AssetGenerationMode;
  manifest: MaterialManifest;
  semanticRole: Extract<MaterialSemanticRole, "identity" | "scene" | "prop">;
  /** 文本材料指向规范 visualSpec 证据时带上它本身；图片材料时缺省。 */
  textEvidence?: AssetVisualSpec;
}

/** 失败 code：参数/类型不合法、缺 visualSpec、缺参考、未确认替换、选中候选已变。 */
export type AssetGenerationPolicyFailureCode =
  | "invalid_asset_type"
  | "visual_spec_unavailable"
  | "reference_unavailable"
  | "replace_confirmation_required"
  | "selected_candidate_changed";

/** 成功带计划；失败带稳定 code 与可直接展示的原因说明，不抛异常。 */
export type AssetGenerationPolicyResult =
  | { ok: true; value: AssetGenerationPlan }
  | { ok: false; code: AssetGenerationPolicyFailureCode; message: string };

/** 统一构造失败结果，保证 code 与 message 成对出现。 */
function fail(
  code: AssetGenerationPolicyFailureCode,
  message: string,
): AssetGenerationPolicyResult {
  return { ok: false, code, message };
}

/** 资产类型到材料语义角色：角色走身份一致性，场景与道具各用一类。 */
function semanticRoleFor(
  type: AssetGenerationPolicyInput["asset"]["type"],
): AssetGenerationPlan["semanticRole"] {
  if (type === "character") return "identity";
  if (type === "scene") return "scene";
  return "prop";
}

/** visualSpec 的规范 JSON 摘要，作为文本材料内容 hash（键序稳定，摘要可复现）。 */
function hashVisualSpec(spec: AssetVisualSpec): string {
  return createHash("sha256").update(canonicalJsonStringify(spec), "utf8").digest("hex");
}

/**
 * 用资产的 visualSpec 组成一条必选文本材料。
 *
 * visualSpec 读不到就返回 `visual_spec_unavailable`——这两个模式（首次生成与替换身份）都靠规范化的
 * 外观事实定身份，拿不到事实就不该继续。材料 id 带模式，方便区分同一资产的不同用途材料。
 */
function textEvidencePlan(
  input: AssetGenerationPolicyInput,
  mode: "initial" | "replace_identity",
  semanticRole: AssetGenerationPlan["semanticRole"],
): AssetGenerationPolicyResult {
  const read = readAssetVisualSpec(input.asset.structured);
  if (read.status !== "available") {
    return fail(
      "visual_spec_unavailable",
      `asset visual specification is ${read.reason}; generation cannot preserve its facts`,
    );
  }
  const manifest = {
    manifestId: `asset-generation-${input.asset.id}-${mode}`,
    materials: [
      {
        materialId: `asset-visual-spec-${input.asset.id}`,
        assetId: input.asset.id,
        contentHash: hashVisualSpec(read.value),
        modality: "text" as const,
        semanticRole,
        subjectIds: [input.asset.id],
        required: true,
        order: 0,
      },
    ],
  };
  const validated = validateMaterialManifest(manifest);
  if (!validated.ok) return fail("reference_unavailable", validated.message);
  return {
    ok: true,
    value: { mode, manifest: validated.value, semanticRole, textEvidence: read.value },
  };
}

/**
 * 纯准入策略：只返回材料清单与模式，不分发、不改选中候选、不调用 provider。
 *
 * 模式判定：显式要求优先；没要求时，有 canonicalImage 就保留身份，否则首次生成。
 * 替换身份要求 `confirmed` 为 true，并且当前选中候选仍等于发起时记录的候选——两次校验缺一不可，
 * 避免「确认后候选被换掉」导致的张冠李戴。保留身份要求候选带内容 hash；缺 hash 无法引用文件内容。
 */
export function planAssetGeneration(
  input: AssetGenerationPolicyInput,
): AssetGenerationPolicyResult {
  const semanticRole = semanticRoleFor(input.asset.type);
  const canonicalImage = input.canonicalImage ?? null;
  const mode: AssetGenerationMode =
    input.requestedMode ?? (canonicalImage ? "preserve_identity" : "initial");

  if (mode === "replace_identity") {
    if (input.confirmed !== true) {
      return fail("replace_confirmation_required", "replace_identity requires confirmed === true");
    }
    if (
      !canonicalImage?.candidateId ||
      input.expectedSelectedCandidateId !== canonicalImage.candidateId
    ) {
      return fail(
        "selected_candidate_changed",
        "selected candidate changed after replace_identity was confirmed",
      );
    }
    return textEvidencePlan(input, mode, semanticRole);
  }

  if (mode === "initial") return textEvidencePlan(input, mode, semanticRole);
  if (!canonicalImage?.contentHash) {
    return fail("reference_unavailable", "canonical image is missing a content hash");
  }
  const manifest = validateMaterialManifest({
    manifestId: `asset-generation-${input.asset.id}-preserve`,
    materials: [
      {
        materialId: canonicalImage.candidateId ?? `asset-image-${input.asset.id}`,
        assetId: input.asset.id,
        ...(canonicalImage.candidateId ? { candidateId: canonicalImage.candidateId } : {}),
        ...(canonicalImage.revision ? { revision: canonicalImage.revision } : {}),
        contentHash: canonicalImage.contentHash,
        modality: "image",
        semanticRole,
        subjectIds: [input.asset.id],
        required: true,
        order: 0,
      },
    ],
  });
  if (!manifest.ok) return fail("reference_unavailable", manifest.message);
  return {
    ok: true,
    value: { mode: "preserve_identity", manifest: manifest.value, semanticRole },
  };
}
