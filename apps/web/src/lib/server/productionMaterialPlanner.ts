/**
 * 按需规划素材依赖（F-01，contracts.md PORTS: F）：算出这个片段到底需要哪些素材、哪些已经有了。
 *
 * 复用优先：已核验的素材（带 `contentHash`）原样覆盖需求，不再生成等价物；只有真正缺失、
 * 且这个片段确实需要的素材才成为生成目标。没有强制的三视图，也没有每镜头一张图：文生视频
 * 分组在没有可复用素材时走零图像模型路径，缺失的真实商品外观记为明确的 gap，不用臆造的
 * 替身顶上。文本兜底卡片只是文字辅助，不算已核验锚点。
 * 边界：纯函数——不排队、不计费、不访问数据库；真实资产的解析与已批准生成的执行由调用方
 * （F 素材服务 / E-06 worker）负责。
 */

import {
  type MaterialSemanticRole,
  type PlanSlice,
  type ProductionResult,
  productionError,
  productionOk,
} from "@markartland/shared";
import type { ThreeViewPoseName } from "./assetPrompt";
import { buildThreeViewPosePrompt } from "./assetPrompt";

/** 参与规划的一个锚点资产及其核验状态；`contentHash` 有值即视为已核验可复用。 */
export interface AssetMaterialSummary {
  assetId: string;
  projectId: string;
  kind: "identity" | "style" | "scene" | "voice";
  /** 已核验素材的内容 hash；`null`/缺省表示还没有可用媒体。 */
  contentHash?: string | null;
  /** 素材修订号，随产物更新递增；未核验时可为 `null`。 */
  revision?: number | null;
  label?: string;
}

/** 一条素材需求的处置方式。 */
export type MaterialRequirementStatus =
  | "reuse"
  | "reuse_candidate"
  | "generate"
  | "gap"
  | "text_fallback";

/** 一条素材需求：要什么角色、指向哪个资产、怎么处置、为什么。 */
export interface MaterialRequirement {
  semanticRole: MaterialSemanticRole;
  /** 主体资产 id；缺省表示这条需求不绑定具体资产。 */
  subjectId: string | null;
  assetId: string | null;
  status: MaterialRequirementStatus;
  reason: string;
  /** 已核验可复用时的内容 hash；生成类需求没有。 */
  contentHash?: string;
  /** 复用素材的修订号。 */
  revision?: number;
  /** 仅在显式请求 turnaround 时给出的单姿势提示词；平时不生成。 */
  posePrompt?: string;
}

/** 一个片段的素材规划结果。 */
export interface MaterialRequirements {
  requirements: MaterialRequirement[];
  /** 为真表示该片段完全不需要图像生成（文生视频或全部复用）。 */
  zeroImageModelPath: boolean;
  notes: string[];
}

/** 规划入参。 */
export interface PlanMaterialsInput {
  /** 片段里只用到锚点、目标与补充说明三个字段，其余字段与素材规划无关。 */
  slice: Pick<PlanSlice, "anchorIds" | "goal" | "contextNotes">;
  /** 片段引用到的锚点及其核验状态；不在 `slice.anchorIds` 里的会被忽略。 */
  anchors: AssetMaterialSummary[];
  capabilities: {
    imageModelAvailable: boolean;
    /** 语音参考走音频/TTS 能力，不看图像模型开关。 */
    audioModelAvailable?: boolean;
    /** 当前部署支持的模式，如 `text`、`reference`；含 `text` 才有文生视频兜底。 */
    videoModes: string[];
  };
  /** 显式请求的转身姿势；空表示不做强制三视图。 */
  requestedPoses?: readonly ThreeViewPoseName[];
  /** 为真表示这次计划需要语音参考（声音锚定）。 */
  needsVoiceReference?: boolean;
  /** 为真表示真实商品/玩法外观必须来自可信媒体，不能用生成图充数。 */
  requiresRealEvidence?: boolean;
}

/** 资产类型到语义角色的固定映射；两边同名，避免各处自行翻译。 */
const ROLE_BY_KIND: Record<AssetMaterialSummary["kind"], MaterialSemanticRole> = {
  identity: "identity",
  style: "style",
  scene: "scene",
  voice: "voice",
};

/**
 * 规划一个片段需要哪些素材。
 *
 * 遍历顺序就是 `anchors` 的输入顺序；同一「角色 + 资产 + 内容 hash」只处理一次，防止同一素材
 * 在需求列表里出现两遍。判定顺序（先命中先定）：已核验 → 复用；voice → 看是否要语音参考；
 * style → 必须有图像模型（文本不能当风格锚点）；要求真实证据的 identity/scene → gap；
 * 其余按有无图像模型在 generate 与 text_fallback 之间选，两样都没有才记 gap。
 *
 * 显式请求的转身姿势单独追加需求：整份规划里找不到该片段的 identity 锚点时直接返回
 * `reference_unavailable`，不静默跳过——请求了姿势却生不出是调用方的输入错误。
 */
export function planMaterials(input: PlanMaterialsInput): ProductionResult<MaterialRequirements> {
  const requirements: MaterialRequirement[] = [];
  const notes: string[] = [];
  const wantedAnchors = new Set(input.slice.anchorIds);

  const requestedPoses = input.requestedPoses ?? [];
  const seenMaterialKeys = new Set<string>();

  for (const anchor of input.anchors) {
    // 只处理片段声明引用的锚点，其余锚点属于别的片段。
    if (!wantedAnchors.has(anchor.assetId)) continue;
    const semanticRole = ROLE_BY_KIND[anchor.kind];
    // 内容 hash 参与去重键：同一资产换过媒体就算另一条需求。
    const materialKey = `${semanticRole}:${anchor.assetId}:${anchor.contentHash ?? "missing"}`;
    if (seenMaterialKeys.has(materialKey)) continue;
    seenMaterialKeys.add(materialKey);
    if (anchor.contentHash) {
      // 复用优先：已核验媒体原样够用，不生成等价物。
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "reuse",
        reason: "verified approved media exists; no equivalent material is generated",
        contentHash: anchor.contentHash,
        revision: anchor.revision ?? undefined,
      });
      continue;
    }
    if (anchor.kind === "voice") {
      if (input.needsVoiceReference) {
        requirements.push({
          semanticRole: "voice",
          subjectId: anchor.assetId,
          assetId: anchor.assetId,
          // 没有音频/TTS 能力就只能记 gap，图像模型帮不上忙。
          status: input.capabilities.audioModelAvailable ? "generate" : "gap",
          reason: input.capabilities.audioModelAvailable
            ? "voice anchor approved but no reference recorded"
            : "voice anchor requested but no audio/TTS capability configured",
        });
      } else {
        notes.push(`voice anchor ${anchor.assetId} unused by this slice`);
      }
      continue;
    }
    // 没有已核验媒体：只有这个片段真的有需要才生成，不做整角色三视图或每镜头配图。
    if (semanticRole === "style") {
      // 风格必须是真实的视觉参考，光有文字不算锚点。
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: input.capabilities.imageModelAvailable ? "generate" : "gap",
        reason: input.capabilities.imageModelAvailable
          ? "style anchor needs one reference image"
          : "style anchor requires an image model; text fallback is not a verified anchor",
      });
      continue;
    }
    // 真实商品/玩法外观必须来自可信媒体：宁可记 gap，也不用生成图充当证据。
    if (input.requiresRealEvidence && (semanticRole === "identity" || semanticRole === "scene")) {
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "gap",
        reason:
          "real product/gameplay appearance must come from trusted media; capture or upload it first",
      });
      continue;
    }
    if (input.capabilities.imageModelAvailable) {
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "generate",
        reason: "slice needs this subject and no verified media exists",
      });
    } else if (input.capabilities.videoModes.includes("text")) {
      // 零图像模型路径：直接文生视频，不对身份做固定承诺。
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "text_fallback",
        reason:
          "no image model: slice runs text-to-video; this stays a textual aid, not a verified anchor",
      });
    } else {
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "gap",
        reason: "no verified media, no image model, and no text-to-video fallback for this slice",
      });
    }
  }

  // 转身姿势只在明确请求时生成；每个姿势都用该片段的 identity 锚点。
  for (const pose of requestedPoses) {
    const identity = input.anchors.find(
      (anchor) => anchor.kind === "identity" && wantedAnchors.has(anchor.assetId),
    );
    if (!identity) {
      return productionError(
        "reference_unavailable",
        "requested turnaround pose has no identity anchor",
        {
          details: { pose },
        },
      );
    }
    requirements.push({
      semanticRole: "identity",
      subjectId: identity.assetId,
      assetId: identity.assetId,
      status: input.capabilities.imageModelAvailable ? "generate" : "gap",
      reason: `explicitly requested pose ${pose} (on-demand, not a mandatory sheet)`,
      posePrompt: buildThreeViewPosePrompt(input.slice.goal, pose),
    });
  }

  if (requirements.length === 0) {
    notes.push("slice needs no material: every requirement is covered by the plan itself");
  }
  // 空需求也满足 every()，因此「不需要素材」同样算零图像模型路径。
  const zeroImageModelPath =
    input.capabilities.videoModes.includes("text") &&
    requirements.every(
      (requirement) => requirement.status === "reuse" || requirement.status === "text_fallback",
    ) &&
    !requirements.some((requirement) => requirement.status === "gap");

  return productionOk({ requirements, zeroImageModelPath, notes });
}
