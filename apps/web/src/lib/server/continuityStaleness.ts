/**
 * 连续性失效（staleness）读模型：判断一次已冻结的生成请求，当初发出去的快照是否仍描述它今天解析到的视觉事实。
 *
 * 数据通道：`mediaCandidates` / `videoCandidates` / `videoTracks` 的冻结快照 + `continuityResolver`
 * 解析出的当前有效材料 → 本模块比较 → 生产页视觉一致性面板（经 `visualContinuityView`）。
 *
 * 判定依据只有三类：材料正文的 contentHash、请求身份（mode / profileId + profileVersion /
 * workflowHash）、材料在语义角色内的对应关系。`updatedAt`、prompt 正文、`visualSpec` 文案、别名和
 * revision 变化都不算失效（`docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md` D-013、D-015）。
 * 陈旧时的用户可见后果只是面板标出状态、原因、changed materialIds 和重生成起点，由用户手动触发重生成：
 * 本模块既不自动改写冻结快照，也不删除既有产物（D-015）。
 *
 * 边界：只读。不排队任务、不删媒体、不改写已冻结快照、不调用 provider 或视觉模型；当前材料一律走
 * `continuityResolver` 重算，快照可信度一律走 `verifyFrozenVideoSnapshot` 的校验口径。
 *
 * 不变量：
 *   1. `unverifiable` 永不退化成 `fresh`：没有快照、快照哈希与自身正文不符、目标不存在或本模块没有
 *      对应闭包时，宁可报告「无法比较」。
 *   2. 比较只由参与比较的字段决定：同样的输入必得同样的结果，进程内 memo 只加速、不改结果。
 *   3. 被 `apps/web/src/lib/i18n/dictionaries.test.ts` 按源码文本扫描：该测试用
 *      `export type <名> =…;` 正则截取 `ContinuityStalenessStatus`、`ContinuityStalenessReasonCode`
 *      的字面量，再要求各语言字典存在 `continuityStaleStatus_*`、`continuityStaleReason_*`、
 *      `continuityStaleIntegrity_*` key。这两个联合体内不得出现 ASCII 引号或分号；新增一个取值
 *      必须同时补字典，否则该测试失败。
 */
import { createHash } from "node:crypto";
import { type MarkArtLandDb, mediaCandidates, videoCandidates, videoTracks } from "@markartland/db";
import {
  GENERATION_SNAPSHOT_KEYS,
  type GenerationSnapshot,
  GenerationSnapshotSchema,
  type MaterialModality,
  type MaterialSemanticRole,
  canonicalJsonStringify,
} from "@markartland/shared";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import {
  type ContinuityReferenceFact,
  resolveStoryboardContinuityReferences,
  resolveVideoTrackContinuityReferences,
} from "./continuityResolver";
import { verifyFrozenVideoSnapshot } from "./videoRemoteRecovery";

/**
 * 各表「这次冻结请求还在飞」的状态集合，结果的 `frozen` 由它们决定；`frozen` 只让 UI 提示不改写，
 * 不阻止比较，也不阻止用户主动重生成。
 *
 * 三个集合按各自的写入取值列全：图片候选沿用 `mediaCandidates` 的状态取值；视频候选与轨道另含远端
 * 结果回收态（`abandoned_pending` 只在视频候选里算在飞，轨道状态取 `GenerationState`，没有该值）。
 * 不在集合里的状态（含 `succeeded` / `failed` / `cancelled`）都当作请求已经结束。
 */
const IN_FLIGHT_MEDIA_STATES = new Set(["queued", "generating", "running"]);
const IN_FLIGHT_VIDEO_STATES = new Set([
  "queued",
  "generating",
  "submitting",
  "remote_pending",
  "abandoned_pending",
  "submission_unknown",
]);
const IN_FLIGHT_TRACK_STATES = new Set([
  "queued",
  "generating",
  "submitting",
  "remote_pending",
  "submission_unknown",
]);

/** 进程内比较结果 memo 的容量上限；只影响命中率，同时防止长期存活的进程无界增长。 */
const COMPARISON_CACHE_LIMIT = 64;
/** 当前材料读不出哈希时的占位串：让「两侧都读不出」在指纹里相等，与读得出的情况不等。 */
const UNAVAILABLE_HASH_PLACEHOLDER = "<unavailable>";

/**
 * 一次比较的结论。`fresh`：比过的字段全部一致；`stale`：至少一项材料变化、新增必填材料或请求身份变化；
 * `unverifiable`：没有可信输入可比（无快照、快照不可信、目标不存在或没有闭包），绝不写成 `fresh`。
 */
export type ContinuityStalenessStatus = "fresh" | "stale" | "unverifiable";

/**
 * 陈旧原因码，与状态一起展示给用户，一个结果可同时命中多条。
 *
 * `material_*` 来自材料差分；`current_hash_unavailable` 只说明有当前材料读不出哈希，单独出现时状态仍可能
 * 是 `fresh`；`mode_changed` / `profile_changed` / `workflow_changed` 来自请求身份比较；其余四个是
 * 「无法比较」的细分原因，与 `unverifiable` 配套。
 */
export type ContinuityStalenessReasonCode =
  | "material_changed"
  | "material_added"
  | "material_removed"
  | "current_hash_unavailable"
  | "mode_changed"
  | "profile_changed"
  | "workflow_changed"
  | "no_snapshot"
  | "snapshot_unverifiable"
  | "target_not_found"
  | "closure_unavailable";

/**
 * 视觉事实链上的一个节点。通常是图中的一行（资产 / 派生资产 / 分镜 / 视频轨）；
 * 比较目标无法归属到图节点时用 `candidate`；`image_flow` 只会作为比较目标出现，
 * 本模块不会把它列为重生成起点（它没有上游视觉材料闭包）。
 */
export interface ContinuityStalenessNode {
  kind: "asset" | "derived_asset" | "storyboard" | "video_track" | "image_flow" | "candidate";
  id: string;
}

/**
 * 重生成起点：能解掉这次失效的最上游节点。
 *
 * 材料正文变了就是持有该正文的节点（例如换图的资产候选，而不是消费它的分镜）；
 * 只有请求身份变了、或差分无法归属时，才是比较目标本身。
 */
export interface ContinuityStalenessFrontierNode extends ContinuityStalenessNode {
  /** `material_source` 表示材料来源节点；`target` 表示退回到比较目标。 */
  reason: "material_source" | "target";
  /** 该节点要重生成的材料 id，多个语义角色的材料会合并到这里并去重。 */
  materialIds: string[];
  /** 该节点命中的原因码，去重后保留首次出现顺序。 */
  reasons: ContinuityStalenessReasonCode[];
}

/** 一条材料差分：同一语义角色下，冻结侧与当前闭包配对之后的结果。 */
export interface ContinuityStalenessDelta {
  kind: "changed" | "removed" | "added";
  /** 所在语义角色，也是差分排序的第一关键字。 */
  semanticRole: MaterialSemanticRole;
  /** 冻结时的 material id（`added` 为 null）。 */
  snapshotMaterialId: string | null;
  /** 当前闭包里的 material id（`removed` 为 null）。 */
  currentMaterialId: string | null;
  /** 冻结请求真正发出去的正文哈希（`added` 为 null）。 */
  snapshotContentHash: string | null;
  /** 当前闭包解析出的正文哈希（读不出时为 null）。 */
  currentContentHash: string | null;
  /** 能归属时，当前材料所属的节点；归属不了为 null。 */
  source: ContinuityStalenessNode | null;
  /** 当前材料是否必填；`removed` 恒为 true，因为当年是冻结请求发过的项。 */
  required: boolean;
}

/**
 * 一次失效比较的完整结果，也是本模块对外的主要形状：状态、原因、材料差分、重生成起点和两侧指纹。
 * 返回对象已深冻结，调用方不要改写。
 */
export interface ContinuityStalenessComparison {
  status: ContinuityStalenessStatus;
  /** 去重后的原因码；可能含 `current_hash_unavailable` 而 `status` 仍是 `fresh`。 */
  reasons: ContinuityStalenessReasonCode[];
  /** 这次比较回答的对象。 */
  target: ContinuityStalenessNode;
  /** 冻结请求是否还在飞；为 true 时面板只提示、不给改写动作。 */
  frozen: boolean;
  /** 冻结快照 ID；没能认出快照时为 null。 */
  snapshotId: string | null;
  /** 用快照正文重算出的规范哈希；快照不可信时为 null。 */
  snapshotCanonicalHash: string | null;
  /** 快照可信度：`verified` 通过校验，另两个分别是「没存快照」和「读不出或哈希不符」。 */
  snapshotIntegrity: "verified" | "legacy_unverifiable" | "snapshot_unverifiable";
  /** 行上存的 `inputFingerprint` 与冻结正文重算值是否一致；null 表示这一行没存过指纹（旧行）。 */
  inputFingerprintMatches: boolean | null;
  /** 冻结侧指纹：有序引用哈希 + mode + profile/workflow 身份。 */
  comparisonFingerprint: string | null;
  /** 当前侧同口径指纹；调用方没给请求身份时，身份部分沿用快照值。 */
  currentComparisonFingerprint: string | null;
  /** 调用方没给当前请求身份时为 false，表示身份这一维没比。 */
  requestIdentityCompared: boolean;
  /** 正文变了但仍能对应的冻结 material id。 */
  changedMaterialIds: string[];
  /** 当前闭包里已无对应项的冻结 material id。 */
  removedMaterialIds: string[];
  /** 冻结请求没发过、当前闭包新增的 material id。 */
  addedMaterialIds: string[];
  /** 材料差分明细，按语义角色和 id 排序，输出顺序稳定。 */
  deltas: ContinuityStalenessDelta[];
  /** 重生成起点，按节点种类权重和 id 排序（见 `NODE_RANK`）。 */
  regenerationFrontier: ContinuityStalenessFrontierNode[];
  /** 冻结请求发出的引用哈希，按 (order, materialId) 排序。 */
  comparedReferenceHashes: string[];
  /** 当前闭包同口径排序的引用哈希。 */
  currentReferenceHashes: string[];
  /** 当前闭包里读不出哈希的材料 id。 */
  unverifiableMaterialIds: string[];
}

/** 目标当前有效闭包里的一个材料，字段口径与编译器产出的 manifest 一致。 */
export interface ContinuityCurrentMaterial {
  /** 稳定 material id，必须按编译器同一算法推导，否则和冻结侧的 id 对不上。 */
  materialId: string;
  /** 媒体正文哈希；读不出（文件缺失等）为 null，比较时按不可验证处理。 */
  contentHash: string | null;
  modality: MaterialModality;
  semanticRole: MaterialSemanticRole;
  /** 闭包内顺序，从 0 开始，由连续性解析器给出；参与指纹和两侧排序。 */
  order: number;
  /** 必填材料缺失判 stale；可选材料缺失只记降级，不单独判 stale。 */
  required: boolean;
  /** 持有该正文的图节点；无法归属为 null。 */
  source: ContinuityStalenessNode | null;
  /**
   * 该材料承载的主体 id；用来判断它是不是已由冻结快照里的关键帧承载（见 `isCarriedByKeyframe`）。
   * 省略等同于空数组，此时只能按 material id 匹配。
   */
  subjectIds?: readonly string[];
}

/**
 * 调用方给出的「今天会用」的请求身份，来自 worker 的 provider 解析结果。
 * 每个字段省略都表示这一维不比，与「和快照相同」不是一回事。
 */
export interface ContinuityRequestIdentity {
  mode?: string;
  profileId?: string;
  /** profile 版本号，整数、随 profile 定义递增。 */
  profileVersion?: number;
  /** null 是合法值，表示该 profile 没有工作流哈希（例如非 ComfyUI 路径）。 */
  workflowHash?: string | null;
}

/** `compareContinuitySnapshot` 的输入：冻结快照 + 当前闭包 + 比较目标。 */
export interface CompareContinuitySnapshotInput {
  snapshot: GenerationSnapshot;
  currentMaterials: readonly ContinuityCurrentMaterial[];
  target: ContinuityStalenessNode;
  /** 冻结请求是否还在飞，原样回填到结果。 */
  frozen?: boolean;
  /** 省略表示不比请求身份，结果里 `requestIdentityCompared` 为 false。 */
  currentRequestIdentity?: ContinuityRequestIdentity;
}

/**
 * 要比较的目标。带 `candidateId` 时只认这一行候选，候选与目标对不上按不存在处理；
 * 不带 `candidateId` 时由本模块挑当前生效的候选（分镜取选中的，轨道优先取选中候选）。
 */
export type ContinuityStalenessTarget =
  | { kind: "media_candidate"; candidateId: string }
  | { kind: "video_candidate"; candidateId: string }
  | { kind: "storyboard"; storyboardId: string; candidateId?: string }
  | { kind: "video_track"; videoTrackId: string; candidateId?: string };

/** `resolveContinuityStaleness` 的输入：项目隔离边界 + 目标 + 可选的当前请求身份。 */
export interface ResolveContinuityStalenessInput {
  /** 项目隔离边界：所有查询都带它，跨项目的目标一律按不存在处理。 */
  projectId: string;
  target: ContinuityStalenessTarget;
  /**
   * 该目标今天会用的请求身份（mode/profile/workflow，来自 worker 的 provider 解析）。
   * 省略时身份这一维报告为「未比较」，而不是假定没变。
   */
  currentRequestIdentity?: ContinuityRequestIdentity;
}

/** 推导 material id 的身份输入，字段与编译器的同名列一一对应。 */
export interface ContinuityMaterialIdentity {
  /** 来源表类型：资产类 kind、`storyboard_image` 或 `legacy_path`。 */
  sourceKind: string;
  sourceId: string;
  /** 来源行的版本号，参与身份计算，改版本号即换 id。 */
  revision: number;
  /** 正文哈希；null 表示读不出，仍参与身份计算。 */
  contentHash: string | null;
  semanticRole: MaterialSemanticRole;
}

/**
 * 稳定 material id：`mat_` + 身份 canonical JSON 的 sha256 前 40 个十六进制字符。
 *
 * 投影与编译器的私有 `stableId("mat", …)` 逐字节一致（`continuityMaterialCompiler.ts`），
 * 冻结快照里的 id 才能直接和当前侧 id 比对；改这里必须同步编译器，否则全量误报 `changed`。
 */
export function continuityMaterialId(identity: ContinuityMaterialIdentity): string {
  return `mat_${createHash("sha256")
    .update(canonicalJsonStringify(identity), "utf8")
    .digest("hex")
    .slice(0, 40)}`;
}

/** 指纹的输入：只有有序引用哈希和请求身份。 */
export interface ContinuityComparisonIdentity {
  mode: string;
  profileId: string;
  /** profile 版本号。 */
  profileVersion: number;
  /** null 表示该 profile 没有工作流哈希。 */
  workflowHash: string | null;
  /** 正文哈希，按 (order, materialId) 排好序；读不出哈希的槽位用占位串代替。 */
  referenceHashes: readonly string[];
}

/**
 * 比较指纹：有序引用正文哈希 + mode + profile/workflow 身份的 sha256。
 * prompt 正文、时长和纯 UI 字段刻意不进指纹（D-013）。
 */
export function continuityComparisonFingerprint(identity: ContinuityComparisonIdentity): string {
  return createHash("sha256")
    .update(
      canonicalJsonStringify({
        mode: identity.mode,
        profileId: identity.profileId,
        profileVersion: identity.profileVersion,
        workflowHash: identity.workflowHash,
        referenceHashes: [...identity.referenceHashes],
      }),
      "utf8",
    )
    .digest("hex");
}

/** 递归冻结普通对象和数组；比较结果只含这两种结构，冻结后调用方改不动。 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** 按 (order, materialId) 排序引用哈希；读不出的槽位用占位串代替，保证两侧同口径可比。 */
function orderedReferenceHashes(
  references: readonly { contentHash: string | null; order: number; materialId: string }[],
): string[] {
  return [...references]
    .sort(
      (left, right) => left.order - right.order || left.materialId.localeCompare(right.materialId),
    )
    .map((reference) => reference.contentHash ?? UNAVAILABLE_HASH_PLACEHOLDER);
}

/**
 * 「无法比较」的统一返回：状态恒为 `unverifiable`，材料差分、指纹和哈希列表全为空，
 * 只保留目标、在飞标记与快照可信度。`reason` 说明是哪一种不可比。
 */
function unverifiableComparison(
  reason: ContinuityStalenessReasonCode,
  target: ContinuityStalenessNode,
  frozen: boolean,
  integrity: ContinuityStalenessComparison["snapshotIntegrity"],
  snapshot?: { id: string; canonicalHash: string },
): ContinuityStalenessComparison {
  /** 只有快照本身已通过哈希校验时，调用方才会把 id 和规范哈希传进来。 */
  const result: ContinuityStalenessComparison = {
    status: "unverifiable",
    reasons: [reason],
    target,
    frozen,
    snapshotId: snapshot?.id ?? null,
    snapshotCanonicalHash: snapshot?.canonicalHash ?? null,
    snapshotIntegrity: integrity,
    inputFingerprintMatches: null,
    comparisonFingerprint: null,
    currentComparisonFingerprint: null,
    requestIdentityCompared: false,
    changedMaterialIds: [],
    removedMaterialIds: [],
    addedMaterialIds: [],
    deltas: [],
    regenerationFrontier: [],
    comparedReferenceHashes: [],
    currentReferenceHashes: [],
    unverifiableMaterialIds: [],
  };
  return deepFreeze(result);
}

/** 从快照引用里取出的比较槽位：只有正文哈希、语义角色和顺序参与比较，不含 provider 角色。 */
interface SnapshotSlot {
  materialId: string;
  contentHash: string;
  semanticRole: MaterialSemanticRole;
  /** 快照内顺序，从 0 开始。 */
  order: number;
}

/** 按 (order, materialId) 排序快照引用，输入数组顺序不同也得到同一份槽位序列。 */
function snapshotSlots(snapshot: GenerationSnapshot): SnapshotSlot[] {
  return [...snapshot.references]
    .map((reference) => ({
      materialId: reference.materialId,
      contentHash: reference.contentHash,
      semanticRole: reference.semanticRole,
      order: reference.order,
    }))
    .sort(
      (left, right) => left.order - right.order || left.materialId.localeCompare(right.materialId),
    );
}

/**
 * 重生成起点的排序权重：资产类排最前（最上游），依次是分镜、轨道、无上游闭包的节点。
 * 面板按这个顺序展示，用户从最早的 stale 步骤开始重生成（D-015）。
 */
const NODE_RANK: Record<ContinuityStalenessNode["kind"], number> = {
  asset: 0,
  derived_asset: 0,
  storyboard: 1,
  video_track: 2,
  image_flow: 3,
  candidate: 3,
};

/** `added` / `removed` 的原因码与 kind 不同名，统一在这里映射，避免各处手写字符串。 */
function deltaReasonCode(delta: ContinuityStalenessDelta): ContinuityStalenessReasonCode {
  if (delta.kind === "changed") return "material_changed";
  if (delta.kind === "removed") return "material_removed";
  return "material_added";
}

/**
 * 汇总重生成起点：同一节点上的多条差分合成一条，材料 id 和原因码都去重。
 * 身份变化或差分无法归属时，起点落在比较目标上；结果按 `NODE_RANK` 和 id 排序。
 */
function buildFrontier(
  deltas: readonly ContinuityStalenessDelta[],
  identityReasons: readonly ContinuityStalenessReasonCode[],
  target: ContinuityStalenessNode,
): ContinuityStalenessFrontierNode[] {
  const byNode = new Map<string, ContinuityStalenessFrontierNode>();
  for (const delta of deltas) {
    // 归属不了来源的差分算在比较目标上。
    const node = delta.source ?? target;
    const key = `${node.kind}\u0000${node.id}`;
    const reason: ContinuityStalenessFrontierNode["reason"] =
      delta.source === null ? "target" : "material_source";
    const materialId = delta.currentMaterialId ?? delta.snapshotMaterialId;
    const reasonCode = deltaReasonCode(delta);
    const existing = byNode.get(key);
    if (existing) {
      if (materialId && !existing.materialIds.includes(materialId)) {
        existing.materialIds.push(materialId);
      }
      if (!existing.reasons.includes(reasonCode)) existing.reasons.push(reasonCode);
      // 只要有差分落在比较目标上，这个节点就标成 target，不再是从属的材料来源。
      if (reason === "target") existing.reason = "target";
      continue;
    }
    byNode.set(key, {
      kind: node.kind,
      id: node.id,
      reason,
      materialIds: materialId ? [materialId] : [],
      reasons: [reasonCode],
    });
  }
  if (identityReasons.length > 0) {
    // 身份变化没有材料来源，一律挂在比较目标上。
    const key = `${target.kind}\u0000${target.id}`;
    const existing = byNode.get(key);
    if (existing) {
      for (const reason of identityReasons) {
        if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
      }
      existing.reason = "target";
    } else {
      byNode.set(key, {
        kind: target.kind,
        id: target.id,
        reason: "target",
        materialIds: [],
        reasons: [...identityReasons],
      });
    }
  }
  return [...byNode.values()].sort(
    (left, right) =>
      NODE_RANK[left.kind] - NODE_RANK[right.kind] || left.id.localeCompare(right.id),
  );
}

/**
 * 比对调用方给的当前请求身份与快照身份，返回命中的原因码。
 *
 * 每一维只在调用方显式给了值时才比：省略即不比。`workflowHash` 的 null 是「该 profile 没有工作流哈希」
 * 这个事实，会参与比较。没给身份时返回空数组，调用方靠 `requestIdentityCompared` 区分「没比」和「比过且相同」。
 * `profileId` 与 `profileVersion` 任一不同都归到 `profile_changed`。
 */
function identityReasonsFor(
  identity: ContinuityRequestIdentity | undefined,
  snapshot: GenerationSnapshot,
): ContinuityStalenessReasonCode[] {
  const reasons = new Set<ContinuityStalenessReasonCode>();
  if (identity === undefined) return [];
  if (identity.mode !== undefined && identity.mode !== snapshot.mode) {
    reasons.add("mode_changed");
  }
  if (identity.profileId !== undefined && identity.profileId !== snapshot.profileRef.profileId) {
    reasons.add("profile_changed");
  }
  if (
    identity.profileVersion !== undefined &&
    identity.profileVersion !== snapshot.profileRef.profileVersion
  ) {
    reasons.add("profile_changed");
  }
  if (
    identity.workflowHash !== undefined &&
    (identity.workflowHash ?? null) !== (snapshot.workflowHash ?? null)
  ) {
    reasons.add("workflow_changed");
  }
  return [...reasons];
}

/**
 * 这条当前材料是否已由冻结快照里的关键帧承载。
 *
 * 带关键帧载体的视频请求只发首帧图，场景 / 角色图记在 `dischargedByKeyframe` 里不再另附；但当前闭包
 * 仍把它们列为必填，若不豁免，每条这样的轨道都会被判成「新增必填材料」。判定两条，任一成立即可：
 *   1. material id 在 `dischargedByKeyframe` 里；
 *   2. 它的主体全部在 `coverage` 里以 `keyframe` 方式承载。资产的 revision（`updatedAt`）会随无关写入
 *      变化而改 id，只按 id 会把「同一张图」误判成新材料；资产图真被换掉时，变化会先出现在分镜图
 *      （首帧）上，由首帧的哈希比较报出，所以这里不会漏掉真实上游变化。
 * 首尾帧本身绝不豁免：它们是载体，必须逐项比较。
 */
function isCarriedByKeyframe(
  snapshot: GenerationSnapshot,
  material: ContinuityCurrentMaterial,
): boolean {
  const continuity = snapshot.continuity;
  if (!continuity?.keyframeCarrier) return false;
  if (material.semanticRole === "first_frame" || material.semanticRole === "last_frame") {
    return false;
  }
  if (continuity.dischargedByKeyframe.includes(material.materialId)) return true;
  const subjects = material.subjectIds ?? [];
  if (subjects.length === 0) return false;
  const keyframeSubjects = new Set(
    continuity.coverage.filter((item) => item.kind === "keyframe").map((item) => item.subjectId),
  );
  return subjects.every((subject) => keyframeSubjects.has(subject));
}

/**
 * 纯比较：冻结快照 vs 当前闭包 + 调用方给的请求身份。
 *
 * 配对分三步，顺序会改变结果，不要重排：
 *   1. 正文哈希与语义角色都相同的先配对，与顺序、revision 无关，所以只改 `updatedAt` 不会被误判成变化；
 *   2. 剩下的在同一语义角色内按位置配对，判为 `changed`（同职责换了正文），避免报成 removed + added；
 *   3. 再剩下的：冻结侧的算 `removed`，当前侧的算 `added`。
 *
 * 文字材料（prompt、visualSpec 文案）不参与比较：`modality === "text"` 的当前材料直接剔除。
 * 判 `stale` 的四个条件是 changed、removed、新增必填材料、请求身份变化；可选材料新增只进 deltas。
 */
function computeComparison(input: CompareContinuitySnapshotInput): ContinuityStalenessComparison {
  const snapshot = input.snapshot;
  const frozenSlots = snapshotSlots(snapshot);
  // 文字材料刻意排除在比较之外：prompt 与 visualSpec 文案（别名、描述）不是视觉身份。
  const currentMaterials = input.currentMaterials.filter(
    (material) => material.modality !== "text",
  );
  // 配对标记：每个槽位只允许参与配对一次，避免同一材料被重复计入差分。
  const frozenUsed = frozenSlots.map(() => false);
  const currentUsed = currentMaterials.map(() => false);
  const deltas: ContinuityStalenessDelta[] = [];

  // 第 1 步：正文相同的直接配对，与顺序和 revision 无关，
  // 这样只改 `updatedAt` 永远不会被当成视觉变化。
  const currentByBody = new Map<string, number[]>();
  currentMaterials.forEach((material, index) => {
    if (material.contentHash === null) return;
    const key = `${material.semanticRole}\u0000${material.contentHash}`;
    const bucket = currentByBody.get(key);
    if (bucket) bucket.push(index);
    else currentByBody.set(key, [index]);
  });
  frozenSlots.forEach((slot, index) => {
    const bucket = currentByBody.get(`${slot.semanticRole}\u0000${slot.contentHash}`);
    const currentIndex = bucket?.shift();
    if (currentIndex === undefined) return;
    frozenUsed[index] = true;
    currentUsed[currentIndex] = true;
  });

  // 第 2 步：同一语义角色内剩下的槽位按位置配对，换了正文的记为 `changed`（同职责、新正文）。
  const remainingFrozenByRole = new Map<MaterialSemanticRole, number[]>();
  frozenSlots.forEach((slot, index) => {
    if (frozenUsed[index]) return;
    const bucket = remainingFrozenByRole.get(slot.semanticRole) ?? [];
    bucket.push(index);
    remainingFrozenByRole.set(slot.semanticRole, bucket);
  });
  const remainingCurrentByRole = new Map<MaterialSemanticRole, number[]>();
  currentMaterials.forEach((material, index) => {
    if (currentUsed[index]) return;
    const bucket = remainingCurrentByRole.get(material.semanticRole) ?? [];
    bucket.push(index);
    remainingCurrentByRole.set(material.semanticRole, bucket);
  });
  for (const [semanticRole, frozenIndexes] of remainingFrozenByRole) {
    const currentIndexes = remainingCurrentByRole.get(semanticRole) ?? [];
    const pairs = Math.min(frozenIndexes.length, currentIndexes.length);
    for (let position = 0; position < pairs; position += 1) {
      const frozenIndex = frozenIndexes[position];
      const currentIndex = currentIndexes[position];
      if (frozenIndex === undefined || currentIndex === undefined) break;
      const slot = frozenSlots[frozenIndex];
      const material = currentMaterials[currentIndex];
      if (slot === undefined || material === undefined) continue;
      frozenUsed[frozenIndex] = true;
      currentUsed[currentIndex] = true;
      deltas.push({
        kind: "changed",
        semanticRole,
        snapshotMaterialId: slot.materialId,
        currentMaterialId: material.materialId,
        snapshotContentHash: slot.contentHash,
        currentContentHash: material.contentHash,
        source: material.source,
        required: material.required,
      });
    }
  }

  // 第 3 步：剩下的分两侧收尾——冻结侧是 `removed`（当年发过、现在没了），
  // 当前侧是 `added`（现在有、当年没发；只有必填的新增才判 stale）。
  frozenSlots.forEach((slot, index) => {
    if (frozenUsed[index]) return;
    deltas.push({
      kind: "removed",
      semanticRole: slot.semanticRole,
      snapshotMaterialId: slot.materialId,
      currentMaterialId: null,
      snapshotContentHash: slot.contentHash,
      currentContentHash: null,
      source: null,
      required: true,
    });
  });
  // 关键帧已承载的材料：冻结时没发它们是设计（`dischargedByKeyframe`），不是漏发，所以不算新增。
  const carriedByKeyframe = new Set<number>();
  currentMaterials.forEach((material, index) => {
    if (currentUsed[index]) return;
    if (isCarriedByKeyframe(snapshot, material)) {
      carriedByKeyframe.add(index);
      return;
    }
    deltas.push({
      kind: "added",
      semanticRole: material.semanticRole,
      snapshotMaterialId: null,
      currentMaterialId: material.materialId,
      snapshotContentHash: null,
      currentContentHash: material.contentHash,
      source: material.source,
      required: material.required,
    });
  });

  // 差分排序：先按出现过的语义角色（字典序），再按 id，保证同一输入输出稳定。
  const roleRank = new Map(
    [...new Set(deltas.map((delta) => delta.semanticRole))]
      .sort()
      .map((role, index) => [role, index]),
  );
  deltas.sort(
    (left, right) =>
      (roleRank.get(left.semanticRole) ?? 99) - (roleRank.get(right.semanticRole) ?? 99) ||
      (left.snapshotMaterialId ?? left.currentMaterialId ?? "").localeCompare(
        right.snapshotMaterialId ?? right.currentMaterialId ?? "",
      ),
  );

  const identityReasons = identityReasonsFor(input.currentRequestIdentity, snapshot);
  const changedMaterialIds = deltas.flatMap((delta) =>
    delta.kind === "changed" && delta.snapshotMaterialId !== null ? [delta.snapshotMaterialId] : [],
  );
  const removedMaterialIds = deltas.flatMap((delta) =>
    delta.kind === "removed" && delta.snapshotMaterialId !== null ? [delta.snapshotMaterialId] : [],
  );
  const addedMaterialIds = deltas.flatMap((delta) =>
    delta.kind === "added" && delta.currentMaterialId !== null ? [delta.currentMaterialId] : [],
  );
  // 关键帧承载的材料没有进冻结请求，也不进当前侧的指纹与不可验证清单，两侧才可比。
  const comparedCurrent = currentMaterials.filter((_, index) => !carriedByKeyframe.has(index));
  const unverifiableMaterialIds = comparedCurrent
    .filter((material) => material.contentHash === null)
    .map((material) => material.materialId);
  // 判 stale 的四个条件：换了正文、少了材料、新增必填材料、请求身份变了。
  // 读不出哈希的可选材料单独不判 stale，只在 reasons 里留 `current_hash_unavailable`。
  const stale =
    changedMaterialIds.length > 0 ||
    removedMaterialIds.length > 0 ||
    deltas.some((delta) => delta.kind === "added" && delta.required) ||
    identityReasons.length > 0;

  const frozenHashes = orderedReferenceHashes(frozenSlots);
  const currentHashes = orderedReferenceHashes(comparedCurrent);
  const identity = input.currentRequestIdentity;
  // 可选材料新增不出原因码（它不判 stale），其余差分、读不出哈希和身份变化都要报给用户。
  const reasons = [
    ...new Set<ContinuityStalenessReasonCode>([
      ...deltas.flatMap((delta): ContinuityStalenessReasonCode[] =>
        delta.kind === "added" && !delta.required ? [] : [deltaReasonCode(delta)],
      ),
      ...(unverifiableMaterialIds.length > 0
        ? (["current_hash_unavailable"] as ContinuityStalenessReasonCode[])
        : []),
      ...identityReasons,
    ]),
  ];

  return {
    status: stale ? "stale" : "fresh",
    reasons,
    target: input.target,
    frozen: input.frozen === true,
    snapshotId: snapshot.snapshotId,
    snapshotCanonicalHash: snapshot.canonicalHash,
    snapshotIntegrity: "verified",
    inputFingerprintMatches: null,
    comparisonFingerprint: continuityComparisonFingerprint({
      mode: snapshot.mode,
      profileId: snapshot.profileRef.profileId,
      profileVersion: snapshot.profileRef.profileVersion,
      workflowHash: snapshot.workflowHash ?? null,
      referenceHashes: frozenHashes,
    }),
    currentComparisonFingerprint: continuityComparisonFingerprint({
      mode: identity?.mode ?? snapshot.mode,
      profileId: identity?.profileId ?? snapshot.profileRef.profileId,
      profileVersion: identity?.profileVersion ?? snapshot.profileRef.profileVersion,
      workflowHash: identity?.workflowHash ?? snapshot.workflowHash ?? null,
      referenceHashes: currentHashes,
    }),
    requestIdentityCompared: identity !== undefined,
    changedMaterialIds,
    removedMaterialIds,
    addedMaterialIds,
    deltas,
    regenerationFrontier: buildFrontier(deltas, identityReasons, input.target),
    comparedReferenceHashes: frozenHashes,
    currentReferenceHashes: currentHashes,
    unverifiableMaterialIds,
  };
}

/**
 * 比较结果的缓存键：把这次比较会读到的每个字段序列化成 canonical JSON。
 * 序列化按 `JSON.stringify` 语义（对象键排序、值为 `undefined` 的键丢弃），
 * 所以键相同就等于参与比较的输入相同，命中时不会拿到按别的事实算出的结果。
 */
function comparisonCacheKey(input: CompareContinuitySnapshotInput): string {
  return canonicalJsonStringify({
    snapshot: input.snapshot.canonicalHash,
    mode: input.snapshot.mode,
    profileRef: input.snapshot.profileRef,
    workflowHash: input.snapshot.workflowHash ?? null,
    references: snapshotSlots(input.snapshot).map((slot) => [
      slot.semanticRole,
      slot.order,
      slot.contentHash,
    ]),
    current: input.currentMaterials.map((material) => [
      material.materialId,
      material.contentHash,
      material.modality,
      material.semanticRole,
      material.order,
      material.required,
      material.source,
      material.subjectIds ?? [],
    ]),
    target: input.target,
    identity: input.currentRequestIdentity ?? null,
    frozen: input.frozen === true,
  });
}

/** 进程内纯 memo，键是参与比较的哈希与材料身份；只加速，不改变结果。 */
const comparisonCache = new Map<string, ContinuityStalenessComparison>();

/**
 * 把冻结快照与当前有效闭包做一次纯比较。
 *
 * 结果按输入 memo：最多 `COMPARISON_CACHE_LIMIT` 条，超出按插入顺序淘汰最旧一条；命中时返回同一个
 * 已深冻结对象。不读盘、不写库、不看 `updatedAt`，同一输入重复调用结果相同。
 */
export function compareContinuitySnapshot(
  input: CompareContinuitySnapshotInput,
): ContinuityStalenessComparison {
  const key = comparisonCacheKey(input);
  const cached = comparisonCache.get(key);
  if (cached) return cached;
  const computed = deepFreeze(computeComparison(input));
  if (comparisonCache.size >= COMPARISON_CACHE_LIMIT) {
    const oldest = comparisonCache.keys().next().value;
    if (oldest !== undefined) comparisonCache.delete(oldest);
  }
  comparisonCache.set(key, computed);
  return computed;
}

/** 一次冻结请求的可比较事实：目标、闭包、快照正文，以及校验指纹用的兜底值。 */
interface FrozenRequest {
  target: ContinuityStalenessNode;
  /** 能算当前闭包的目标种类；null 表示该目标没有上游视觉材料闭包（资产 / 派生资产 / 图流候选）。 */
  closure: { kind: "storyboard" | "video_track"; id: string } | null;
  /** 冻结的快照正文；null 表示这一行没存过快照（旧数据）。 */
  snapshotJson: string | null;
  /** 行上存过的输入指纹；null 表示旧行没存，结果的 `inputFingerprintMatches` 也是 null。 */
  inputFingerprint: string | null;
  /** 校验快照指纹时的兜底 prompt，快照自身没带 prompt 时使用。 */
  prompt: string;
  /** 校验快照指纹时的兜底模型名。 */
  model: string | null;
  /** 兜底时长，单位秒；图片候选恒为 0。 */
  durationSec: number;
  /** 这次请求是否还在飞，由各表的在飞状态集合判定。 */
  frozen: boolean;
}

/** 找到则 `found`；目标不存在则 `missing`，并带上要报告为不存在的节点。 */
type FrozenRequestLoad = { found: FrozenRequest } | { missing: ContinuityStalenessNode };

/**
 * 读取一条图片候选的冻结请求；按 projectId 隔离，行不存在返回 `missing`。
 */
function mediaCandidateFrozenRequest(
  db: MarkArtLandDb,
  projectId: string,
  candidateId: string,
): FrozenRequestLoad {
  const row = db
    .select()
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.projectId, projectId), eq(mediaCandidates.id, candidateId)))
    .get();
  if (!row) return { missing: { kind: "candidate", id: candidateId } };
  // 只有这四种 targetKind 能当图节点比较，其余（如 `track`）一律退回 candidate。
  const nodeKind =
    row.targetKind === "asset" ||
    row.targetKind === "derived_asset" ||
    row.targetKind === "storyboard" ||
    row.targetKind === "image_flow"
      ? row.targetKind
      : "candidate";
  return {
    found: {
      target: { kind: nodeKind, id: row.targetId },
      // 只有分镜图片候选走连续性闭包；资产 / 派生资产 / 图流候选在当前编译路径里没有上游视觉材料闭包。
      closure:
        row.targetKind === "storyboard" && row.mediaKind === "image"
          ? { kind: "storyboard", id: row.targetId }
          : null,
      snapshotJson: row.generationSnapshotRef,
      inputFingerprint: row.inputFingerprint,
      prompt: row.prompt ?? "",
      model: row.model,
      durationSec: 0,
      frozen: IN_FLIGHT_MEDIA_STATES.has(row.state),
    },
  };
}

/**
 * 读取一条视频候选的冻结请求；比较目标固定为它所属的轨道，闭包也用轨道闭包。
 *
 * 兜底 prompt 传空串：视频快照自带 `prompt.final`，空串只在快照没带 prompt 时当兜底值。
 */
function videoCandidateFrozenRequest(
  db: MarkArtLandDb,
  projectId: string,
  candidateId: string,
): FrozenRequestLoad {
  const row = db
    .select()
    .from(videoCandidates)
    .where(and(eq(videoCandidates.projectId, projectId), eq(videoCandidates.id, candidateId)))
    .get();
  if (!row) return { missing: { kind: "candidate", id: candidateId } };
  return {
    found: {
      target: { kind: "video_track", id: row.trackId },
      closure: { kind: "video_track", id: row.trackId },
      snapshotJson: row.generationSnapshotRef,
      inputFingerprint: row.inputFingerprint,
      prompt: "",
      model: row.remoteModel,
      durationSec: row.durationSec,
      frozen: IN_FLIGHT_VIDEO_STATES.has(row.state),
    },
  };
}

/** 目标本身存在但没有可用候选时合成一条无快照的请求，由调用方报成 `no_snapshot`。 */
function noSnapshotForTarget(target: ContinuityStalenessNode): FrozenRequestLoad {
  return {
    found: {
      target,
      closure: null,
      snapshotJson: null,
      inputFingerprint: null,
      prompt: "",
      model: null,
      durationSec: 0,
      frozen: false,
    },
  };
}

/**
 * 取一个分镜当前生效的图片候选（`selected`），同目标多行时取最新创建的一条。
 * 一条都没有时返回无快照请求，结果是 `no_snapshot`（`unverifiable`），而不是 fresh。
 */
function selectedStoryboardCandidate(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string,
): FrozenRequestLoad {
  const row = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, storyboardId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt))
    .get();
  if (!row) return noSnapshotForTarget({ kind: "storyboard", id: storyboardId });
  return mediaCandidateFrozenRequest(db, projectId, row.id);
}

/**
 * 读取一条视频轨的冻结请求。优先级：选中候选 → 轨道下最新一条带快照的候选 → 轨道行自己的
 * `generationSnapshotRef`。走最后一条时没有行级指纹（`inputFingerprint` 记 null）。
 *
 * 轨道行不存在返回 `missing`；选中候选读不到（已被删）会退回后两级，而不是把整条轨判成不存在。
 */
function trackFrozenRequest(
  db: MarkArtLandDb,
  projectId: string,
  videoTrackId: string,
): FrozenRequestLoad {
  const target: ContinuityStalenessNode = { kind: "video_track", id: videoTrackId };
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
    .get();
  if (!track) return { missing: target };
  if (track.selectedCandidateId) {
    const selected = videoCandidateFrozenRequest(db, projectId, track.selectedCandidateId);
    if ("found" in selected) return selected;
  }
  const latest = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, projectId),
        eq(videoCandidates.trackId, videoTrackId),
        isNotNull(videoCandidates.generationSnapshotRef),
      ),
    )
    .orderBy(desc(videoCandidates.createdAt))
    .limit(1)
    .get();
  if (latest) return videoCandidateFrozenRequest(db, projectId, latest.id);
  return {
    found: {
      target,
      closure: { kind: "video_track", id: videoTrackId },
      snapshotJson: track.generationSnapshotRef,
      inputFingerprint: null,
      prompt: "",
      model: track.model,
      durationSec: track.durationSec,
      frozen: IN_FLIGHT_TRACK_STATES.has(track.state),
    },
  };
}

/**
 * 按目标种类取冻结请求。
 *
 * 显式带 `candidateId` 时校验候选确实属于该目标（storyboard 要比 targetKind+targetId，video_track 要比
 * trackId），对不上按 `missing` 处理，避免把别的目标的快照当成这个目标的证据。
 */
function loadFrozenRequest(
  db: MarkArtLandDb,
  projectId: string,
  target: ContinuityStalenessTarget,
): FrozenRequestLoad {
  switch (target.kind) {
    case "media_candidate":
      return mediaCandidateFrozenRequest(db, projectId, target.candidateId);
    case "video_candidate":
      return videoCandidateFrozenRequest(db, projectId, target.candidateId);
    case "storyboard": {
      const node: ContinuityStalenessNode = { kind: "storyboard", id: target.storyboardId };
      if (!target.candidateId) {
        return selectedStoryboardCandidate(db, projectId, target.storyboardId);
      }
      const loaded = mediaCandidateFrozenRequest(db, projectId, target.candidateId);
      if ("missing" in loaded) return { missing: node };
      return loaded.found.target.kind === "storyboard" &&
        loaded.found.target.id === target.storyboardId
        ? loaded
        : { missing: node };
    }
    case "video_track": {
      const node: ContinuityStalenessNode = { kind: "video_track", id: target.videoTrackId };
      if (!target.candidateId) {
        return trackFrozenRequest(db, projectId, target.videoTrackId);
      }
      const loaded = videoCandidateFrozenRequest(db, projectId, target.candidateId);
      if ("missing" in loaded) return { missing: node };
      return loaded.found.target.id === target.videoTrackId ? loaded : { missing: node };
    }
  }
}

/**
 * 用连续性解析器算目标今天的有效材料，material id 与编译器同口径。
 *
 * 只有 `not_found` 诊断表示目标不存在，返回 `found: false`；其他诊断（如身份歧义）由准入 / 审计 owner
 * 负责，不在这里阻断，材料照常返回给比较。
 */
function currentMaterialsForClosure(
  db: MarkArtLandDb,
  projectId: string,
  closure: NonNullable<FrozenRequest["closure"]>,
): { materials: ContinuityCurrentMaterial[]; found: boolean } {
  const resolution =
    closure.kind === "storyboard"
      ? resolveStoryboardContinuityReferences(db, { projectId, storyboardId: closure.id })
      : resolveVideoTrackContinuityReferences(db, { projectId, videoTrackId: closure.id });
  if (resolution.diagnostics.some((diagnostic) => diagnostic.code === "not_found")) {
    return { materials: [], found: false };
  }
  return {
    materials: resolution.references.map((reference) => currentMaterialForFact(reference)),
    found: true,
  };
}

/** 把解析器的一条引用事实转成比较用的材料：id 按编译器口径重算，source 指向持有正文的节点。 */
function currentMaterialForFact(reference: ContinuityReferenceFact): ContinuityCurrentMaterial {
  return {
    materialId: continuityMaterialId({
      sourceKind: reference.sourceKind,
      sourceId: reference.sourceId,
      revision: reference.revision,
      contentHash: reference.contentHash,
      semanticRole: reference.semanticRole,
    }),
    contentHash: reference.contentHash,
    modality: reference.modality,
    semanticRole: reference.semanticRole,
    order: reference.order,
    required: reference.required,
    source: sourceNodeForFact(reference),
    subjectIds: reference.subjectIds,
  };
}

/**
 * 当前事实正文所属的节点。`legacy_path` 帧属于轨道行本身，没有可独立重生成的节点，返回 null。
 */
function sourceNodeForFact(reference: ContinuityReferenceFact): ContinuityStalenessNode | null {
  if (reference.sourceKind === "asset") return { kind: "asset", id: reference.sourceId };
  if (reference.sourceKind === "derived_asset") {
    return { kind: "derived_asset", id: reference.sourceId };
  }
  if (reference.sourceKind === "storyboard_image") {
    return { kind: "storyboard", id: reference.sourceId };
  }
  return null;
}

/** 快照身份字段白名单，与共享 schema 的键集合同源。 */
const SNAPSHOT_KEYS = new Set(GENERATION_SNAPSHOT_KEYS);

/**
 * 只保留 schema 认识的键后重新序列化快照正文。
 *
 * 图片快照多存了一个 `projectionDiagnostics`（见 `workers.ts` 的 `frozenImageSnapshot`），严格 schema
 * 会拒绝它；而身份只由 schema 已知的键决定（`computeSnapshotCanonicalHash` 正是投影这些键），
 * 所以校验前先丢掉未知键。JSON 解析不出对象时返回 null，调用方按不可验证处理。
 */
function knownSnapshotJson(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const known: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (SNAPSHOT_KEYS.has(key)) known[key] = value;
    }
    return JSON.stringify(known);
  } catch {
    return null;
  }
}

/**
 * 算一个目标的冻结请求相对当前有效材料的失效状态。
 *
 * 只读：只查询、校验、比较、报告，不排队、不删除、不选中、不冻结任何东西。
 * 每条失败路径都返回 `unverifiable` 并带细分原因：`target_not_found`（行不存在，或闭包目标不存在）、
 * `no_snapshot`（没存快照，或只能识别为 legacy）、`snapshot_unverifiable`（正文读不出，或哈希与自身
 * 不符）、`closure_unavailable`（目标种类没有上游闭包）。校验通过后在比较结果上补出行级指纹是否匹配。
 */
export function resolveContinuityStaleness(
  db: MarkArtLandDb,
  input: ResolveContinuityStalenessInput,
): ContinuityStalenessComparison {
  const loaded = loadFrozenRequest(db, input.projectId, input.target);
  if ("missing" in loaded) {
    return unverifiableComparison("target_not_found", loaded.missing, false, "legacy_unverifiable");
  }
  const request = loaded.found;
  if (!request.snapshotJson) {
    return unverifiableComparison(
      "no_snapshot",
      request.target,
      request.frozen,
      "legacy_unverifiable",
    );
  }
  // 校验用的是净化后的正文，不是行里存的原始字符串；指纹也据此重算。
  const sanitized = knownSnapshotJson(request.snapshotJson);
  if (sanitized === null) {
    return unverifiableComparison(
      "snapshot_unverifiable",
      request.target,
      request.frozen,
      "snapshot_unverifiable",
    );
  }
  const integrity = verifyFrozenVideoSnapshot(sanitized, {
    prompt: request.prompt,
    durationSec: request.durationSec,
    model: request.model,
  });
  if (integrity.status !== "verified") {
    // 没快照和快照不可信拆成两个原因码：UI 对旧数据的文案与新数据损坏的文案不同。
    return unverifiableComparison(
      integrity.status === "legacy_unverifiable" ? "no_snapshot" : "snapshot_unverifiable",
      request.target,
      request.frozen,
      integrity.status,
    );
  }
  // 上面已通过 safeParse 与哈希校验，这里的 parse 不会再抛。
  const snapshot = GenerationSnapshotSchema.parse(JSON.parse(sanitized));
  const verifiedSnapshot = { id: snapshot.snapshotId, canonicalHash: integrity.canonicalHash };
  if (!request.closure) {
    return unverifiableComparison(
      "closure_unavailable",
      request.target,
      request.frozen,
      "verified",
      verifiedSnapshot,
    );
  }
  const closure = currentMaterialsForClosure(db, input.projectId, request.closure);
  if (!closure.found) {
    return unverifiableComparison(
      "target_not_found",
      request.target,
      request.frozen,
      "verified",
      verifiedSnapshot,
    );
  }
  const comparison = compareContinuitySnapshot({
    snapshot,
    currentMaterials: closure.materials,
    target: request.target,
    frozen: request.frozen,
    // 没给身份就不传，让缓存键里记成 null。
    ...(input.currentRequestIdentity
      ? { currentRequestIdentity: input.currentRequestIdentity }
      : {}),
  });
  // 在缓存的比较结果上补出行级指纹与可信哈希：比较本身不依赖这两项。
  return deepFreeze({
    ...comparison,
    inputFingerprintMatches:
      request.inputFingerprint === null
        ? null
        : request.inputFingerprint === integrity.inputFingerprint,
    snapshotCanonicalHash: integrity.canonicalHash,
    snapshotIntegrity: "verified" as const,
  });
}

/** 清空比较 memo，供测试隔离用；缓存是纯的，清了不改变任何结果。 */
export function resetContinuityStalenessCache(): void {
  comparisonCache.clear();
}
