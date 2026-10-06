/**
 * 生产页视觉一致性面板的只读投影（读模型）：把几个 owner 已经算好的事实拼成一屏可渲染的视图。
 *
 * 数据通道：`compileContinuityMaterials`（当前有效材料闭包）、候选行上的冻结 `GenerationSnapshot`
 * （真正发出去的东西，逐条引用含 provider 角色）、`resolveMediaCandidateGateEvidence`（视觉 gate）、
 * `resolveContinuityStaleness`（哈希失效与最小重生成起点）→ 本模块拼装 →
 * `GET /api/projects/[projectId]/visual-continuity` → `VisualContinuityPanel`。
 *
 * 边界：这是视图，不是事实来源。本模块不重算哈希、相似度、容量或 gate 结论，也不写任何表；它只做
 * join、把 owner 产出的稳定码排序去重，并且不为机器状态自己编文案（界面优先查
 * `visualContinuityCode_<code>` 等字典 key，缺 key 时原样显示稳定 token）。判定规则要改就改 owner。
 *
 * null / 缺失的语义（界面据此区分「没有」「读不出」和「不存在」）：
 *   - `sent === null`：候选没有可读的冻结快照（旧数据或正文坏了），不是「一条引用都没发」；
 *   - `sent === []` 才是「发过请求，但没有引用」；
 *   - `contentHash === null`：材料读不出正文哈希，失效比较按不可验证处理；
 *   - `closure.status === "unavailable"`：闭包没编译出来，此时没有材料列表；
 *   - `effectiveCandidateId === null`：这个目标一条候选都没有；
 *   - `stale === null`：这次没做失效比较（目标连候选行都没有时才会出现）。
 *
 * 不变量：`targets` 的顺序原样保留；行不存在的目标直接跳过，不报错——过期的页面 id 只表现为少一张卡。
 * 已知限制：资产 / 派生资产目标的候选没有上游材料闭包，失效比较恒为 `unverifiable`
 * （`closure_unavailable`），与设计文档「已核实的实现限制」一致。
 */
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  mediaAssetVersions,
  mediaCandidates,
  storyboards,
  tasks,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import {
  GENERATION_SNAPSHOT_KEYS,
  type GenerationSnapshot,
  GenerationSnapshotSchema,
  type MaterialModality,
  type MaterialSemanticRole,
  type SnapshotContinuity,
} from "@markartland/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { planAssetGeneration } from "./assetGenerationPolicy";
import { compileContinuityMaterials } from "./continuityMaterialCompiler";
import {
  type ContinuityStalenessNode,
  type ContinuityStalenessReasonCode,
  type ContinuityStalenessStatus,
  resolveContinuityStaleness,
} from "./continuityStaleness";
import {
  type MediaCandidateGateEvidence,
  type MediaCandidateGateStatus,
  type MediaCandidateManualProvenance,
  resolveMediaCandidateGateEvidence,
} from "./mediaCandidates";

/**
 * 所有生成入口共享的稳定设计码，取自设计文档「失败语义」表与 D-017（页面 / Agent / 批量同码同据）。
 * 前七个是准入判定码；`pending_evidence` 只出现在读模型里（新建对象待验证），准入从不以它阻断或要求确认。
 * 路由、Agent 与批处理返回同一批码；界面按 `visualContinuityCode_<code>` 查本地化文案，缺 key 时
 * 原样显示码本身。
 */
export const VISUAL_CONTINUITY_DESIGN_CODES = [
  "reference_unavailable",
  "ambiguous_identity",
  "reference_capacity_insufficient",
  "continuity_state_conflict",
  "visual_gate_confirmation_required",
  "candidate_visual_mismatch",
  "unverifiable_legacy",
  /**
   * 当前策略下新建、但还没有产出视觉证据的对象：不是旧数据、不要求确认、不阻断生成；
   * 界面引导用户生成或采用候选。与 `unverifiable_legacy` 互斥。
   */
  "pending_evidence",
] as const;
/** 设计码；取值域即上方数组，与 `VisualContinuityReadCode` 一起构成 `VisualContinuityCode`。 */
export type VisualContinuityDesignCode = (typeof VISUAL_CONTINUITY_DESIGN_CODES)[number];

/**
 * 读模型自己的展示码：描述「呈现事实」而不是生成阻断。它们同样是稳定字符串，
 * 界面不会为机器状态自己编文案。
 */
export const VISUAL_CONTINUITY_READ_CODES = [
  /** 必填材料不在冻结请求里，也没有帧载体能顶上。 */
  "sent_carrier_missing",
  /** 可选材料被排除在冻结请求之外。 */
  "optional_material_reduced",
  /** 排除了可选材料却没有记录原因。 */
  "reduction_reason_unrecorded",
  /** gate 证据还在，但已与候选正文 / 快照对不上。 */
  "visual_gate_stale",
  /** 候选没有可用的 gate 证据。 */
  "visual_gate_unavailable",
  /** 读不出冻结请求，实发载体无法核对。 */
  "no_visual_evidence",
  /** 闭包里有材料是冻结之后才加进来的。 */
  "material_added_since_freeze",
  /** 有效闭包没能编译出来。 */
  "closure_unavailable",
  /** 旧数据：界面给显式的修复 / 升级入口，而不是当通过。 */
  "repair_available",
] as const;
/** 读模型码；取值域即上方数组，表示「呈现事实」而不是生成阻断。 */
export type VisualContinuityReadCode = (typeof VISUAL_CONTINUITY_READ_CODES)[number];
/** 设计码与读模型码的并集，即 `codes` 数组里允许出现的取值。 */
export type VisualContinuityCode = VisualContinuityDesignCode | VisualContinuityReadCode;

const DESIGN_CODE_SET: ReadonlySet<string> = new Set<string>(VISUAL_CONTINUITY_DESIGN_CODES);

/** 判断一个码是否属于设计码集合：用于只透传 owner 产出的设计码，未知码一律丢弃。 */
export function isVisualContinuityDesignCode(code: string): code is VisualContinuityDesignCode {
  return DESIGN_CODE_SET.has(code);
}

/** 面板支持的目标种类，也是 route 的 `kind` 查询参数的取值域。 */
export type VisualContinuityTargetKind = "asset" | "derived_asset" | "storyboard" | "video_track";

/** 目标种类清单；route 用它回报 `expectedKind`，顺序即界面顺序。 */
export const VISUAL_CONTINUITY_TARGET_KINDS: readonly VisualContinuityTargetKind[] = [
  "asset",
  "derived_asset",
  "storyboard",
  "video_track",
];

/** 把 route 的 query 参数收窄成目标种类；不合法时 route 直接返回 400。 */
export function isVisualContinuityTargetKind(value: string): value is VisualContinuityTargetKind {
  return (VISUAL_CONTINUITY_TARGET_KINDS as readonly string[]).includes(value);
}

/**
 * 一个闭包材料是怎么到 provider 的。`keyframe_discharge_unverified` 是诚实的旧状态：
 * 必填材料自己没有引用，但旧的冻结请求带过帧角色的载体，只是没留下覆盖证明。
 */
export type VisualContinuityCarrierKind =
  | "reference"
  | "keyframe"
  | "text"
  | "keyframe_discharge_unverified"
  | "not_carried"
  | "unverifiable";

/** gate 状态，比 owner 的状态多一个 `none`：目标没有生效候选，没有证据可谈。 */
export type VisualContinuityGateStatus = MediaCandidateGateStatus | "none";

/** 选中动作的许可；规则与选择 owner 逐条对齐，见 `selectionForCandidate`。 */
export type VisualContinuitySelection =
  | "allowed"
  | "confirmation_required"
  | "blocked"
  | "already_selected";

/** 冻结快照里一条真正发出去的引用，字段口径与快照正文一致。 */
export interface VisualContinuitySentFact {
  materialId: string;
  semanticRole: string;
  /** 发给 provider 的角色；null 表示快照没记这个字段。 */
  providerRole: string | null;
  contentHash: string;
  /** 这次传输的正文上记过的 subjectIds；快照没记时为 undefined。 */
  subjectIds?: string[];
  /** 快照内顺序，从 0 开始。 */
  order: number;
}

/** 当前有效闭包里的一个材料（owner 的 manifest 投影）。 */
export interface VisualContinuityMaterialFact {
  materialId: string;
  semanticRole: MaterialSemanticRole;
  modality: MaterialModality;
  /** 这个材料负责的主体资产 id；必填材料没有载体时，这些主体进 `uncheckedRequiredSubjectIds`。 */
  subjectIds: string[];
  required: boolean;
  /** 正文哈希；null 表示读不出。 */
  contentHash: string | null;
  /** 闭包内顺序，从 0 开始。 */
  order: number;
}

/** 一条可选材料降级记录；`reasonCode` 为 null 表示快照那侧没记原因。 */
export interface VisualContinuityReductionFact {
  materialId: string;
  reasonCode: string | null;
}

/** 失效事实的视图投影，内容与 `ContinuityStalenessComparison` 的比较部分一一对应。 */
export interface VisualContinuityStaleFact {
  status: ContinuityStalenessStatus;
  reasons: ContinuityStalenessReasonCode[];
  /** 冻结请求是否还在飞；为 true 时界面只提示，不给重生成动作。 */
  frozen: boolean;
  changedMaterialIds: string[];
  removedMaterialIds: string[];
  addedMaterialIds: string[];
  /** 当前闭包里读不出哈希的材料 id。 */
  unverifiableMaterialIds: string[];
  /** 重生成起点，已按最上游优先排好序。 */
  frontier: {
    kind: ContinuityStalenessNode["kind"];
    id: string;
    reason: "material_source" | "target";
    materialIds: string[];
    reasons: ContinuityStalenessReasonCode[];
  }[];
}

/** 一个候选的原始事实：gate 证据 + 从冻结快照读出的事实 + 降级记录。 */
export interface VisualContinuityCandidateFact {
  candidateId: string;
  state: string;
  selected: boolean;
  /** 创建时间，epoch 毫秒；视图按它倒序排候选。 */
  createdAt: number;
  gate: MediaCandidateGateEvidence;
  /** 冻结请求真正发过的引用，按快照数组原顺序；null 表示读不出（不是「没发」）。 */
  sent: VisualContinuitySentFact[] | null;
  /** 冻结请求用的 mode；读不出时为 null。 */
  mode: string | null;
  /** 载体规划证明，只有旧快照缺这个字段；null 表示没有。 */
  continuity?: SnapshotContinuity | null;
  reductions: VisualContinuityReductionFact[];
  /** 只给该目标生效的那个候选填（限制单个目标的读取成本），其余为 null。 */
  stale: VisualContinuityStaleFact | null;
}

/** 一个目标进投影前的全部事实。 */
export interface VisualContinuityItemFacts {
  targetKind: VisualContinuityTargetKind;
  targetId: string;
  /** 界面标题：资产名、`场号-镜序` 或 `#轨序`。 */
  label: string;
  /** 目标当前有效材料闭包；`unavailable` 时带 owner 给的 code 与 message。 */
  closure:
    | { status: "available"; materials: VisualContinuityMaterialFact[] }
    | { status: "unavailable"; code: string; message: string };
  /** 候选，最新创建的在前。 */
  candidates: VisualContinuityCandidateFact[];
  /** 该目标上一次尝试被服务端拒绝的稳定 code（容量、缺引用、需确认等）；没有则为 null。 */
  blocked: { code: string; detail: string } | null;
  /** 被之后成功结果取代的最近一次失败；缺省等同 null。 */
  blockedHistory?: { code: string; detail: string } | null;
}

/** 一个材料最终怎么被带到 provider：载体种类 + 实际发送的引用 + 降级 / 新增标记。 */
export interface VisualContinuityCarrierView {
  materialId: string;
  semanticRole: MaterialSemanticRole;
  modality: MaterialModality;
  subjectIds: string[];
  required: boolean;
  contentHash: string | null;
  carrier: VisualContinuityCarrierKind;
  /** 实际发出去的引用身份；`carrier` 为 `not_carried` / `unverifiable` 时为 null。 */
  sent: VisualContinuitySentFact | null;
  reduced: boolean;
  /** 降级原因；没记原因时为 null。 */
  reductionReason: string | null;
  /** 该材料是冻结之后才加进闭包的（属失效，不算降级）。 */
  addedSinceFreeze: boolean;
}

/** 候选的界面视图：gate、失效标记、指纹与选中许可。 */
export interface VisualContinuityCandidateView {
  candidateId: string;
  state: string;
  selected: boolean;
  createdAt: number;
  gateStatus: MediaCandidateGateStatus;
  /** 证据是否已与候选正文或快照对不上（gate 的 `stale` 原样透传）。 */
  stale: boolean;
  /** 产出这份证据的 delivery gate 运行 id；没有证据时为 null。 */
  runId: string | null;
  /** 证据应当匹配的指纹（候选正文 + 快照哈希）；没有证据时为 null。 */
  expectedFingerprint: string | null;
  /** 产出这份证据的选择策略版本（`CONTINUITY_SELECTION_POLICY_VERSION`）。 */
  policyVersion: string;
  /** 人工审批来源；没有人工介入时为 null。 */
  manual: MediaCandidateManualProvenance | null;
  /** 快照里的 mode；读不出时为 null。 */
  mode: string | null;
  /** 这个候选现在能不能选，规则见 `selectionForCandidate`。 */
  selection: VisualContinuitySelection;
  /** 实际发出的引用条数；快照读不出时为 null。 */
  sentCarrierCount: number | null;
  codes: VisualContinuityCode[];
}

/** 一个目标卡片要渲染的全部内容。 */
export interface VisualContinuityItemView {
  targetKind: VisualContinuityTargetKind;
  targetId: string;
  label: string;
  /** 生效候选的 gate 状态；没有候选时为 `none`。 */
  gateStatus: VisualContinuityGateStatus;
  /** 生效候选：选中优先，否则最新创建的一条；没有候选时为 null。 */
  effectiveCandidateId: string | null;
  candidates: VisualContinuityCandidateView[];
  /** 当前闭包材料逐个的载体视图。 */
  carriers: VisualContinuityCarrierView[];
  reductions: { materialId: string; semanticRole: MaterialSemanticRole; reason: string | null }[];
  /** 必填材料的主体里，冻结请求可证明没有携带的那些。 */
  uncheckedRequiredSubjectIds: string[];
  /** 生效候选的失效事实；没做比较时为 null。 */
  stale: VisualContinuityStaleFact | null;
  /**
   * 旧数据：gate 标 legacy、快照读不出且不可比，或资产的 visualSpec 不是当前版本。
   * 没有候选的新建对象不是旧数据，见 `pendingEvidence`。
   */
  legacy: boolean;
  /** 当前策略下新建、还没有任何候选证据：待验证，既不要求确认也不提供 legacy 修复入口。 */
  pendingEvidence: boolean;
  /** 修复入口：`available` 时界面给显式 backfill，而不是当通过。 */
  repair: { available: boolean; kind: "legacy_backfill" | null };
  blocked: { code: string; detail: string } | null;
  /** 已被之后一次成功结果取代的最近一次失败；界面折叠为「历史」，不再当作当前阻断。 */
  blockedHistory: { code: string; detail: string } | null;
  /** 去重后的全部 code，界面按顺序展示。 */
  codes: VisualContinuityCode[];
  /** 闭包编译失败时 owner 给的 code；闭包可用时为 null。 */
  closureCode: string | null;
  /** 最小重生成入口（D-015）——只展示，永不自动触发。 */
  regeneration: VisualContinuityStaleFact["frontier"];
}

/** 判断快照记录的 provider / 语义角色是不是帧角色（`first_frame`、`last_frame` 等）。 */
const FRAME_ROLE_PATTERN = /frame/i;

/** 一个材料的载体种类：文字材料算 `text`，其余按角色名里有没有 frame 分帧载体与引用图。 */
function carrierKindFor(
  material: VisualContinuityMaterialFact,
  sent: VisualContinuitySentFact,
): VisualContinuityCarrierKind {
  if (material.modality === "text") return "text";
  const role = sent.providerRole ?? sent.semanticRole;
  return FRAME_ROLE_PATTERN.test(role) ? "keyframe" : "reference";
}

/**
 * 与选择 owner 的 `gateAllowsSelection` 对齐：失效或 gate 失败的候选永远不可选；warn / unavailable
 * 需要严格确认；已是当前选中则算幂等重复。失效与失败 gate 排在 `already_selected` 之前判断，
 * 这样丢了证据的成片会显示「需要处理」而不是「已定稿」。
 */
export function selectionForCandidate(
  fact: Pick<VisualContinuityCandidateFact, "state" | "selected" | "gate">,
): VisualContinuitySelection {
  if (fact.gate.stale) return "blocked";
  if (fact.gate.status === "fail") return "blocked";
  if (fact.state !== "succeeded") return "blocked";
  if (fact.selected) return "already_selected";
  if (fact.gate.status === "warn" || fact.gate.status === "unavailable") {
    return "confirmation_required";
  }
  return "allowed";
}

/**
 * 一个候选命中的码：gate 失败 / 警告 / 不可用 / 不可验证、证据过期，以及快照读不出（`no_visual_evidence`）。
 * 这些码按固定顺序追加，供界面稳定展示。
 */
function candidateCodes(fact: VisualContinuityCandidateFact): VisualContinuityCode[] {
  const codes: VisualContinuityCode[] = [];
  if (fact.gate.status === "fail") codes.push("candidate_visual_mismatch");
  if (fact.gate.status === "warn" || fact.gate.status === "unavailable") {
    codes.push("visual_gate_confirmation_required");
  }
  if (fact.gate.status === "unavailable") codes.push("visual_gate_unavailable");
  if (fact.gate.stale) codes.push("visual_gate_stale");
  if (fact.gate.status === "legacy_unverifiable") codes.push("unverifiable_legacy");
  if (fact.sent === null) codes.push("no_visual_evidence");
  return codes;
}

/**
 * 纯投影：owner 事实进、面板视图出；界面显示的每个判定都来自 owner 已经产出的事实。
 *
 * 载体分支的顺序是有意的，不要重排：
 *   1. 快照读不出 → `unverifiable`（不猜）；
 *   2. 材料在快照里有对应引用 → 按角色分 `text` / `keyframe` / `reference`；
 *   3. 该材料是冻结之后新增的 → `not_carried`，属失效不算降级；
 *   4. 可选材料没发 → `not_carried` + 降级；快照没记原因时补 `reduction_reason_unrecorded`；
 *   5. 必填材料没有自己的引用时看这次请求是否带了帧载体：旧快照（没有 `continuity`）算
 *      `keyframe_discharge_unverified`；新快照查 `continuity.coverage` 覆盖它的全部 subject 才算数，
 *      覆盖不全才报 `sent_carrier_missing`；
 *   6. 其余必填材料缺失 → `sent_carrier_missing`。
 *
 * 必填且 `not_carried` 的材料，其 subject 汇总进 `uncheckedRequiredSubjectIds`（输出前去重）。
 * `legacy` 的判定：没有候选、gate 标 legacy、或快照读不出且失效比较不可信；置 true 时同时给出
 * `repair_available`，让界面走显式修复而不是当通过。
 */
export function projectVisualContinuityItem(
  facts: VisualContinuityItemFacts,
): VisualContinuityItemView {
  // 候选统一按创建时间倒序，后面的「生效候选」和界面顺序都依赖它。
  const candidates = [...facts.candidates].sort((a, b) => b.createdAt - a.createdAt);
  // 生效候选：选中优先，没有选中就取最新创建的一条；一条候选都没有时为 null。
  const effective = candidates.find((candidate) => candidate.selected) ?? candidates[0] ?? null;
  const sent = effective?.sent ?? null;
  const sentByMaterial = new Map<string, VisualContinuitySentFact>();
  for (const reference of sent ?? []) sentByMaterial.set(reference.materialId, reference);
  // 这次请求里有没有帧角色引用，决定没带自己引用的必填材料能否靠关键帧顶。
  const frameCarrierSent = (sent ?? []).some(
    (reference) =>
      FRAME_ROLE_PATTERN.test(reference.providerRole ?? "") ||
      FRAME_ROLE_PATTERN.test(reference.semanticRole),
  );
  const addedSinceFreeze = new Set(effective?.stale?.addedMaterialIds ?? []);
  const reductionByMaterial = new Map<string, string | null>();
  for (const reduction of effective?.reductions ?? []) {
    reductionByMaterial.set(reduction.materialId, reduction.reasonCode);
  }
  const materials = facts.closure.status === "available" ? facts.closure.materials : [];
  const codes: VisualContinuityCode[] = [];
  const uncheckedRequiredSubjectIds: string[] = [];
  const carriers: VisualContinuityCarrierView[] = [];
  const reductions: VisualContinuityItemView["reductions"] = [];

  for (const material of materials) {
    const reference = sentByMaterial.get(material.materialId) ?? null;
    let carrier: VisualContinuityCarrierKind;
    let reduced = false;
    let reductionReason: string | null = null;
    if (sent === null) {
      carrier = "unverifiable";
    } else if (reference) {
      carrier = carrierKindFor(material, reference);
    } else if (addedSinceFreeze.has(material.materialId)) {
      // 冻结之后上游才加进来的材料：这是失效，不是降级。
      carrier = "not_carried";
    } else if (!material.required) {
      carrier = "not_carried";
      reduced = true;
      reductionReason = reductionByMaterial.get(material.materialId) ?? null;
      if (reductionReason === null) codes.push("reduction_reason_unrecorded");
    } else if (frameCarrierSent && effective !== null && !effective.continuity) {
      carrier = "keyframe_discharge_unverified";
    } else if (frameCarrierSent && effective?.continuity) {
      // 覆盖证明要求这个材料的每个 subject 都有条目；缺一个就不能算被帧载体携带。
      const covered = material.subjectIds.map((subjectId) =>
        effective.continuity?.coverage.find((entry) => entry.subjectId === subjectId),
      );
      if (covered.length > 0 && covered.every((entry) => entry !== undefined)) {
        carrier = covered.some((entry) => entry?.kind === "keyframe") ? "keyframe" : "reference";
      } else {
        carrier = "not_carried";
        codes.push("sent_carrier_missing");
      }
    } else {
      carrier = "not_carried";
      codes.push("sent_carrier_missing");
    }
    if (reduced) {
      reductions.push({
        materialId: material.materialId,
        semanticRole: material.semanticRole,
        reason: reductionReason,
      });
      codes.push("optional_material_reduced");
    }
    if (material.required && carrier === "not_carried") {
      uncheckedRequiredSubjectIds.push(...material.subjectIds);
    }
    if (addedSinceFreeze.has(material.materialId)) codes.push("material_added_since_freeze");
    carriers.push({
      materialId: material.materialId,
      semanticRole: material.semanticRole,
      modality: material.modality,
      subjectIds: [...material.subjectIds],
      required: material.required,
      contentHash: material.contentHash,
      carrier,
      sent: reference,
      reduced,
      reductionReason,
      addedSinceFreeze: addedSinceFreeze.has(material.materialId),
    });
  }

  const stale = effective?.stale ?? null;
  // 三种情况都按旧数据处理：没有候选、gate 自己标了 legacy、快照读不出且失效比较不可信。
  // 没有候选时要看闭包：当前策略下建出来的对象（闭包可算）只是还没有证据，属待验证；
  // 只有 visualSpec 缺失 / 版本不受支持（`visual_spec_unavailable`）这类证明它早于当前策略的才是 legacy；
  // 因别的原因（缺图、类型不支持）算不出闭包的对象既不冒充旧数据也不冒充待验证，由闭包码说明。
  const legacy =
    effective === null
      ? facts.closure.status === "unavailable" && facts.closure.code === "visual_spec_unavailable"
      : effective.gate.status === "legacy_unverifiable" ||
        (effective.sent === null && stale?.status === "unverifiable");
  const pendingEvidence = effective === null && facts.closure.status === "available";
  if (legacy) codes.push("unverifiable_legacy");
  if (pendingEvidence) codes.push("pending_evidence");
  // 材料失效也共用这条码：对界面都是「证据不再对得上」。
  if (stale?.status === "stale") codes.push("visual_gate_stale");
  if (facts.closure.status === "unavailable") {
    codes.push("closure_unavailable");
    // 只透传认识的设计码，未知码不猜。
    if (isVisualContinuityDesignCode(facts.closure.code)) codes.push(facts.closure.code);
  }
  if (facts.blocked && isVisualContinuityDesignCode(facts.blocked.code)) {
    codes.push(facts.blocked.code);
  }
  if (legacy) codes.push("repair_available");
  if (effective) codes.push(...candidateCodes(effective));

  // 去重但保留首次出现的顺序，界面按这个顺序排码。
  const uniqueCodes = [...new Set(codes)];

  return {
    targetKind: facts.targetKind,
    targetId: facts.targetId,
    label: facts.label,
    gateStatus: effective?.gate.status ?? "none",
    effectiveCandidateId: effective?.candidateId ?? null,
    candidates: candidates.map((candidate) => ({
      candidateId: candidate.candidateId,
      state: candidate.state,
      selected: candidate.selected,
      createdAt: candidate.createdAt,
      gateStatus: candidate.gate.status,
      stale: candidate.gate.stale,
      runId: candidate.gate.runId,
      expectedFingerprint: candidate.gate.expectedFingerprint,
      policyVersion: candidate.gate.policyVersion,
      manual: candidate.gate.manual,
      mode: candidate.mode,
      selection: selectionForCandidate(candidate),
      sentCarrierCount: candidate.sent?.length ?? null,
      codes: candidateCodes(candidate),
    })),
    carriers,
    reductions,
    uncheckedRequiredSubjectIds: [...new Set(uncheckedRequiredSubjectIds)],
    stale,
    legacy,
    pendingEvidence,
    repair: { available: legacy, kind: legacy ? "legacy_backfill" : null },
    blocked: facts.blocked,
    blockedHistory: facts.blockedHistory ?? null,
    codes: uniqueCodes,
    closureCode: facts.closure.status === "unavailable" ? facts.closure.code : null,
    regeneration: stale?.frontier ?? [],
  };
}

// ── 事实装载：只做数据库读与 owner 调用 ─────────────────────────────────

/** 快照身份字段白名单，与 `continuityStaleness` 用的是同一份键集合。 */
const SNAPSHOT_KEYS: ReadonlySet<string> = new Set(GENERATION_SNAPSHOT_KEYS);

/**
 * 解析候选行里的冻结快照正文：先丢掉 schema 不认识的键（例如 `projectionDiagnostics`），再做严格校验。
 * 未知键既不属于身份、又会被严格 schema 拒绝，所以先净化再解析；解析不出、不是对象或校验失败都返回
 * null，调用方按「读不出」处理而不是当空快照。
 */
function readFrozenSnapshot(raw: string | null): GenerationSnapshot | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const known: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (SNAPSHOT_KEYS.has(key)) known[key] = entry;
    }
    const result = GenerationSnapshotSchema.safeParse(known);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** 把快照投影成「实发引用 + mode + 载体规划证明」；没有快照时三者都是 null。 */
function sentReferences(snapshot: GenerationSnapshot | null): {
  sent: VisualContinuitySentFact[] | null;
  mode: string | null;
  continuity: SnapshotContinuity | null;
} {
  if (!snapshot) return { sent: null, mode: null, continuity: null };
  return {
    sent: snapshot.references.map((reference) => ({
      materialId: reference.materialId,
      semanticRole: reference.semanticRole,
      providerRole: reference.providerRole ?? null,
      contentHash: reference.contentHash,
      ...(reference.subjectIds ? { subjectIds: [...reference.subjectIds] } : {}),
      order: reference.order,
    })),
    mode: snapshot.mode,
    continuity: snapshot.continuity ?? null,
  };
}

/** 把失效比较结果复制成视图形状；数组都另拷一份，视图改不到 owner 的冻结对象。 */
function staleFacts(
  comparison: ReturnType<typeof resolveContinuityStaleness>,
): VisualContinuityStaleFact {
  return {
    status: comparison.status,
    reasons: [...comparison.reasons],
    frozen: comparison.frozen,
    changedMaterialIds: [...comparison.changedMaterialIds],
    removedMaterialIds: [...comparison.removedMaterialIds],
    addedMaterialIds: [...comparison.addedMaterialIds],
    unverifiableMaterialIds: [...comparison.unverifiableMaterialIds],
    frontier: comparison.regenerationFrontier.map((node) => ({
      kind: node.kind,
      id: node.id,
      reason: node.reason,
      materialIds: [...node.materialIds],
      reasons: [...node.reasons],
    })),
  };
}

/**
 * 找该目标生成任务的最近结果，取 `failureReason` 里 `:` 之前的稳定 code。
 *
 * 以最近一次终态（`succeeded` / `failed`）为准：最近一次是失败才算当前阻断；最近一次是成功时，
 * 更早的失败只折叠进 `blockedHistory`，不再当成现状（D-062）。排队 / 运行中 / 已取消的任务没有结果，
 * 不参与判定。
 *
 * 先把本项目所有终态任务按创建时间倒序读进内存，再按类型 + 关联对象过滤：读放大随项目历史增长，
 * 面板每个目标都会调一次。没有失败记录、没有关联对象或不带 code 时对应字段为 null。
 */
function blockedForTarget(
  db: MarkArtLandDb,
  projectId: string,
  kind: string,
  id: string,
  types: readonly string[],
): {
  blocked: { code: string; detail: string } | null;
  blockedHistory: { code: string; detail: string } | null;
} {
  const rows = db
    .select({
      type: tasks.type,
      state: tasks.state,
      failureReason: tasks.failureReason,
      relatedObject: tasks.relatedObject,
      createdAt: tasks.createdAt,
    })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), inArray(tasks.state, ["failed", "succeeded"])))
    .orderBy(desc(tasks.createdAt))
    .all()
    .filter(
      (candidate) =>
        types.includes(candidate.type) &&
        candidate.relatedObject?.kind === kind &&
        candidate.relatedObject.id === id,
    );
  const failureOf = (row: (typeof rows)[number] | undefined) => {
    const failureReason = row?.failureReason?.trim();
    if (!failureReason) return null;
    const code = failureReason.split(":", 1)[0]?.trim() ?? "";
    return code ? { code, detail: failureReason } : null;
  };
  const latest = rows[0];
  if (latest?.state === "failed") return { blocked: failureOf(latest), blockedHistory: null };
  // 最近一次是成功：它之前最近的失败折叠成历史。
  return { blocked: null, blockedHistory: failureOf(rows.find((row) => row.state === "failed")) };
}

/**
 * 取资产 / 派生资产当前选中的图片候选及其内容哈希。
 *
 * 哈希从 `mediaAssetVersions.sha256` 按 `dataRef`（Data Root 相对路径）反查，查询不带 projectId——
 * `dataRef` 本身就是全局路径。同一路径存在多个不同哈希时返回 null，交给比较侧按不可验证处理，
 * 而不是任选一个；没有选中候选或候选没有落盘文件时返回 null，表示「没有 canonical 图」。
 */
function selectedImageCandidate(
  db: MarkArtLandDb,
  projectId: string,
  targetKind: "asset" | "derived_asset",
  targetId: string,
): { candidateId: string; contentHash: string | null } | null {
  const rows = db
    .select({ id: mediaCandidates.id, filePath: mediaCandidates.filePath })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, targetKind),
        eq(mediaCandidates.targetId, targetId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .all();
  const candidate = rows[0];
  if (!candidate?.filePath) return null;
  const hashes = [
    ...new Set(
      db
        .select({ sha256: mediaAssetVersions.sha256 })
        .from(mediaAssetVersions)
        .where(eq(mediaAssetVersions.dataRef, candidate.filePath))
        .all()
        .map((row) => row.sha256),
    ),
  ];
  return {
    candidateId: candidate.id,
    contentHash: hashes.length === 1 ? (hashes[0] ?? null) : null,
  };
}

/**
 * 资产 / 派生资产的闭包事实：按 projectId 取行后交给 `planAssetClosure`。
 * 派生资产的类型与结构化字段取自它的 base 资产（base 行缺失时按空值处理）；目标行不存在返回 null。
 */
function assetClosureFacts(
  db: MarkArtLandDb,
  projectId: string,
  target: { kind: "asset" | "derived_asset"; id: string },
): { closure: VisualContinuityItemFacts["closure"]; label: string } | null {
  if (target.kind === "asset") {
    const row = db
      .select()
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, target.id)))
      .get();
    if (!row) return null;
    return planAssetClosure(db, projectId, {
      kind: "asset",
      id: target.id,
      label: row.name,
      type: row.type,
      structured: row.structured,
    });
  }
  const row = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, target.id)))
    .get();
  if (!row) return null;
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, row.baseAssetId)))
    .get();
  return planAssetClosure(db, projectId, {
    kind: "derived_asset",
    id: target.id,
    label: row.name,
    type: base?.type ?? "",
    structured: base?.structured ?? {},
  });
}

/**
 * 按资产类型规划闭包：只有 character / scene / prop 三类有视觉闭包，其余类型返回
 * `reference_unavailable` 且 message 说明原因；支持的类型交给 `planAssetGeneration`，
 * 它的失败 code 与 message 原样透传，本函数不另造码。
 */
function planAssetClosure(
  db: MarkArtLandDb,
  projectId: string,
  target: {
    kind: "asset" | "derived_asset";
    id: string;
    label: string;
    type: string;
    structured: Record<string, unknown>;
  },
): { closure: VisualContinuityItemFacts["closure"]; label: string } {
  const { type } = target;
  if (type !== "character" && type !== "scene" && type !== "prop") {
    return {
      label: target.label,
      closure: {
        status: "unavailable",
        code: "reference_unavailable",
        message: `${target.kind} ${target.id} has no supported visual asset type`,
      },
    };
  }
  const canonical = selectedImageCandidate(db, projectId, target.kind, target.id);
  const planned = planAssetGeneration({
    asset: { id: target.id, type, structured: target.structured },
    canonicalImage: canonical,
  });
  if (!planned.ok) {
    return {
      label: target.label,
      closure: { status: "unavailable", code: planned.code, message: planned.message },
    };
  }
  return {
    label: target.label,
    closure: {
      status: "available",
      materials: planned.value.manifest.materials.map((material) => ({
        materialId: material.materialId,
        semanticRole: material.semanticRole,
        modality: material.modality,
        subjectIds: [...material.subjectIds],
        required: material.required,
        contentHash: material.contentHash ?? null,
        order: material.order,
      })),
    },
  };
}

/** 用编译器算分镜 / 视频轨的当前材料闭包；失败时把 owner 的 code 与 message 原样放进 `closure`。 */
function closureFactsFromCompiler(
  db: MarkArtLandDb,
  projectId: string,
  target: { kind: "storyboard"; id: string } | { kind: "video_track"; id: string },
): VisualContinuityItemFacts["closure"] {
  const compiled = compileContinuityMaterials(db, { projectId, target });
  if (!compiled.ok) {
    return { status: "unavailable", code: compiled.code, message: compiled.message };
  }
  return {
    status: "available",
    materials: compiled.value.manifest.materials.map((material) => ({
      materialId: material.materialId,
      semanticRole: material.semanticRole,
      modality: material.modality,
      subjectIds: [...material.subjectIds],
      required: material.required,
      contentHash: material.contentHash ?? null,
      order: material.order,
    })),
  };
}

/**
 * 读一个资产 / 派生资产 / 分镜目标的全部图片候选，最新创建的在前。
 *
 * gate 证据与快照逐行取；`reductions` 与 `stale` 留空：降级原因在快照的 `continuity.optionalReductions`
 * 里（装载侧目前没有投影进来），失效比较只对上层的生效候选做，避免每个候选都读一次闭包。
 */
function mediaCandidateFacts(
  db: MarkArtLandDb,
  input: {
    projectId: string;
    targetKind: "asset" | "derived_asset" | "storyboard";
    targetId: string;
  },
): VisualContinuityCandidateFact[] {
  const rows = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.targetKind, input.targetKind),
        eq(mediaCandidates.targetId, input.targetId),
        eq(mediaCandidates.mediaKind, "image"),
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt))
    .all();
  return rows.map((row) => {
    const { sent, mode, continuity } = sentReferences(
      readFrozenSnapshot(row.generationSnapshotRef),
    );
    return {
      candidateId: row.id,
      state: row.state,
      selected: row.selected,
      createdAt: row.createdAt,
      gate: resolveMediaCandidateGateEvidence(db, {
        projectId: input.projectId,
        candidateKind: "media_candidate",
        candidateId: row.id,
        filePath: row.filePath,
        generationSnapshotRef: row.generationSnapshotRef,
        inputFingerprint: row.inputFingerprint,
        legacyErrorReason: row.errorReason,
      }),
      sent,
      mode,
      continuity,
      reductions: [],
      stale: null,
    };
  });
}

/**
 * 读一条视频轨的全部候选，最新创建的在前。
 *
 * 轨道表只存 `selectedCandidateId`，候选行没有 `selected` 列，所以这里一律记 false，
 * 由 `loadOneItem` 按轨道行的选中 id 回填；`state` 原样透传，仅把 `succeeded` 显式映射一遍。
 */
function videoCandidateFacts(
  db: MarkArtLandDb,
  input: { projectId: string; trackId: string },
): VisualContinuityCandidateFact[] {
  const rows = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, input.projectId),
        eq(videoCandidates.trackId, input.trackId),
      ),
    )
    .orderBy(desc(videoCandidates.createdAt))
    .all();
  return rows.map((row) => {
    const { sent, mode, continuity } = sentReferences(
      readFrozenSnapshot(row.generationSnapshotRef),
    );
    return {
      candidateId: row.id,
      state: row.state === "succeeded" ? "succeeded" : row.state,
      selected: false,
      createdAt: row.createdAt,
      gate: resolveMediaCandidateGateEvidence(db, {
        projectId: input.projectId,
        candidateKind: "video_candidate",
        candidateId: row.id,
        filePath: row.filePath,
        generationSnapshotRef: row.generationSnapshotRef,
        inputFingerprint: row.inputFingerprint,
        legacyErrorReason: row.errorReason,
      }),
      sent,
      mode,
      continuity,
      reductions: [],
      stale: null,
    };
  });
}

/** 装载输入：项目隔离边界 + 页面当前显示的目标。 */
export interface LoadVisualContinuityInput {
  projectId: string;
  /** 页面当前显示的目标行，顺序原样保留；本模块不去重（route 已用 Set 去过重）。 */
  targets: ReadonlyArray<{ kind: VisualContinuityTargetKind; id: string }>;
}

/**
 * 为请求的目标逐条拼面板视图。
 *
 * 行不存在（已被删）的目标直接跳过，过期的页面 id 只表现为少一张卡，不报错——一次请求里有少量
 * 失效 id 是正常的，为它让整页失败得不偿失。
 */
export function loadVisualContinuityItems(
  db: MarkArtLandDb,
  input: LoadVisualContinuityInput,
): VisualContinuityItemView[] {
  const items: VisualContinuityItemView[] = [];
  for (const target of input.targets) {
    const item = loadOneItem(db, input.projectId, target);
    if (item) items.push(item);
  }
  return items;
}

/**
 * 装载单个目标：取事实（闭包 + 候选 + 上次失败码）→ 给生效候选补一次失效比较 → 交给纯投影。
 *
 * 三种目标的差异集中在这里：资产 / 派生资产走 `planAssetGeneration` 的闭包，分镜与视频轨走编译器闭包；
 * 视频轨的选中状态来自轨道行（候选行没有 `selected` 列）；失效比较每个目标只做一次。
 * 目标行不存在时返回 null，由 `loadVisualContinuityItems` 跳过。
 */
function loadOneItem(
  db: MarkArtLandDb,
  projectId: string,
  target: { kind: VisualContinuityTargetKind; id: string },
): VisualContinuityItemView | null {
  if (target.kind === "asset" || target.kind === "derived_asset") {
    const loaded = assetClosureFacts(db, projectId, { kind: target.kind, id: target.id });
    if (!loaded) return null;
    const candidates = mediaCandidateFacts(db, {
      projectId,
      targetKind: target.kind,
      targetId: target.id,
    });
    const effective = candidates.find((candidate) => candidate.selected) ?? candidates[0] ?? null;
    if (effective) {
      // 资产类候选没有上游材料闭包，比较结果会报 closure_unavailable（设计文档记录的限制）。
      effective.stale = staleFacts(
        resolveContinuityStaleness(db, {
          projectId,
          target: { kind: "media_candidate", candidateId: effective.candidateId },
        }),
      );
    }
    return projectVisualContinuityItem({
      targetKind: target.kind,
      targetId: target.id,
      label: loaded.label,
      closure: loaded.closure,
      candidates,
      ...blockedForTarget(db, projectId, target.kind, target.id, [
        target.kind === "asset" ? "asset_image_generation" : "derived_asset_generation",
      ]),
    });
  }

  if (target.kind === "storyboard") {
    const row = db
      .select()
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, target.id)))
      .get();
    if (!row) return null;
    const candidates = mediaCandidateFacts(db, {
      projectId,
      targetKind: "storyboard",
      targetId: target.id,
    });
    const effective = candidates.find((candidate) => candidate.selected) ?? candidates[0] ?? null;
    // 一条候选都没有时改用分镜自身的 id 比较：这样至少能报出「没有快照」而不是空白。
    const staleTarget = effective
      ? ({ kind: "media_candidate", candidateId: effective.candidateId } as const)
      : ({ kind: "storyboard", storyboardId: target.id } as const);
    const stale = staleFacts(resolveContinuityStaleness(db, { projectId, target: staleTarget }));
    if (effective) effective.stale = stale;
    return projectVisualContinuityItem({
      targetKind: "storyboard",
      targetId: target.id,
      label: `${row.sceneNo}-${row.order + 1}`,
      closure: closureFactsFromCompiler(db, projectId, { kind: "storyboard", id: target.id }),
      candidates,
      ...blockedForTarget(db, projectId, "storyboard", target.id, ["storyboard_image_generation"]),
    });
  }

  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, target.id)))
    .get();
  if (!track) return null;
  const candidates = videoCandidateFacts(db, { projectId, trackId: target.id });
  // 候选行没有 selected 列，选中状态只能按轨道行的 selectedCandidateId 回填。
  for (const candidate of candidates) {
    if (candidate.candidateId === track.selectedCandidateId) candidate.selected = true;
  }
  const effective = candidates.find((candidate) => candidate.selected) ?? candidates[0] ?? null;
  // 没有候选时退回轨道自身的 id：至少能报出轨道行的快照与在飞状态。
  const staleTarget = effective
    ? ({ kind: "video_candidate", candidateId: effective.candidateId } as const)
    : ({ kind: "video_track", videoTrackId: target.id } as const);
  const stale = staleFacts(resolveContinuityStaleness(db, { projectId, target: staleTarget }));
  if (effective) effective.stale = stale;
  return projectVisualContinuityItem({
    targetKind: "video_track",
    targetId: target.id,
    label: `#${track.order + 1}`,
    closure: closureFactsFromCompiler(db, projectId, { kind: "video_track", id: target.id }),
    candidates,
    ...blockedForTarget(db, projectId, "video_track", target.id, ["video_generation"]),
  });
}
