/**
 * 视觉一致性面板的展示词汇：字典 key 到稳定机器码的回退、状态码到状态 token 的映射、指纹缩写。
 *
 * 数据通道：`VisualContinuityPanel` 传入字典 `t` 与 owner 产出的码 / 状态；本模块不取数据。
 * 边界：每个可见字符串都经 `visualContinuityLabel` 解析——字典里有 key 就用字典文案，否则原样显示稳定
 * 机器码，永不退回英文散文；缺少的 key 归 i18n owner 补（T-E06-F04-037）。机器码是共享契约，页面不改写、
 * 不解释。
 * 不变量：被 `apps/web/src/components/production/productionSurface.tokens.test.ts` 按源码文本扫描：三张
 * 状态表只能用登记的 status token（`-soft` 底、`-fg` 文字、`-border` 描边），不得出现原色类、hex 颜色
 * 字面量或任意颜色值；`pass` 用 success 三元组、`fail` 用 danger 三元组、未核实态用 awaiting 的现状
 * 原样保留。
 * @see docs/design-rules/DESIGN.md（§2.4 登记语义色、§2.6 登记分类色、D-006 状态五态）
 */

import { knownDiagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import type { Dict } from "@/lib/i18n/dictionaries";
import type { ContinuityStalenessStatus } from "@/lib/server/continuityStaleness";
import type {
  VisualContinuityCarrierKind,
  VisualContinuityGateStatus,
  VisualContinuityItemView,
  VisualContinuitySelection,
} from "@/lib/server/visualContinuityView";

/**
 * 解析一个可选的字典 key：拿到非空字符串就用它，否则回退到稳定机器码。
 *
 * 空串按「没有这个 key」处理，避免界面上出现空标签。
 */
export function visualContinuityLabel(t: Dict, key: string, fallback: string): string {
  const table = t as unknown as Record<string, unknown>;
  const value = table[key];
  return typeof value === "string" && value.trim() ? value : fallback;
}

/** 一个标签概念：i18n owner 该补的字典 key，以及今天显示的机器码。 */
export interface VisualContinuityLabel {
  /** 字典 key；`visualContinuityText` 用它取文案。 */
  key: string;
  /** 字典还没有这个 key 时显示的稳定机器码。 */
  token: string;
}

const label = (key: string, token: string): VisualContinuityLabel => ({ key, token });

/** 面板用到的全部标签概念；`token` 同时也是服务端码，界面缺 key 时直接展示它。 */
export const VISUAL_CONTINUITY_LABELS = {
  gatePass: label("visualContinuityGatePass", "pass"),
  gateWarn: label("visualContinuityGateWarn", "warn"),
  gateFail: label("visualContinuityGateFail", "fail"),
  gateUnavailable: label("visualContinuityGateUnavailable", "unavailable"),
  gateManual: label("visualContinuityGateManual", "manual"),
  gateLegacy: label("visualContinuityGateLegacy", "legacy_unverifiable"),
  gateNone: label("visualContinuityGateNone", "no_visual_evidence"),
  gateHeading: label("visualContinuityGate", "visual_gate"),
  staleFresh: label("visualContinuityStaleFresh", "fresh"),
  staleStale: label("visualContinuityStaleStale", "stale"),
  staleUnverifiable: label("visualContinuityStaleUnverifiable", "unverifiable"),
  staleHeading: label("visualContinuityStale", "stale"),
  staleReasons: label("visualContinuityStaleReasons", "stale_reasons"),
  changedMaterials: label("visualContinuityChangedMaterials", "changed_materials"),
  regeneration: label("visualContinuityRegeneration", "regeneration_from"),
  required: label("visualContinuityRequired", "required"),
  optional: label("visualContinuityOptional", "optional"),
  subjects: label("visualContinuitySubjects", "subjects"),
  carrier: label("visualContinuityCarrier", "carrier"),
  carrierReference: label("visualContinuityCarrierReference", "reference"),
  carrierKeyframe: label("visualContinuityCarrierKeyframe", "keyframe"),
  carrierText: label("visualContinuityCarrierText", "text"),
  carrierKeyframeUnverified: label(
    "visualContinuityCarrierKeyframeUnverified",
    "keyframe_discharge_unverified",
  ),
  carrierNotCarried: label("visualContinuityCarrierNotCarried", "not_carried"),
  carrierUnverifiable: label("visualContinuityCarrierUnverifiable", "unverifiable"),
  uncheckedSubjects: label(
    "visualContinuityUncheckedSubjects",
    "required_subjects_without_carrier",
  ),
  reductions: label("visualContinuityReductions", "optional_reductions"),
  noReductions: label("visualContinuityNoReductions", "no_optional_reduction"),
  candidates: label("visualContinuityCandidates", "candidates"),
  selectCandidate: label("visualContinuitySelectCandidate", "select_candidate"),
  selectionAllowed: label("visualContinuitySelectionAllowed", "selectable"),
  selectionConfirmRequired: label(
    "visualContinuitySelectionConfirmRequired",
    "visual_gate_confirmation_required",
  ),
  selectionBlocked: label("visualContinuitySelectionBlocked", "not_selectable"),
  selectionAlreadySelected: label("visualContinuitySelectionSelected", "selected"),
  blocked: label("visualContinuityBlocked", "blocked"),
  preserveIdentity: label("visualContinuityPreserveIdentity", "preserve_identity"),
  replaceIdentity: label("visualContinuityReplaceIdentity", "replace_identity"),
  replaceConfirmTitle: label("visualContinuityReplaceConfirmTitle", "replace_identity"),
  replaceConfirmMessage: label(
    "visualContinuityReplaceConfirmMessage",
    "replace_identity_is_destructive",
  ),
  repairLegacy: label("visualContinuityRepairLegacy", "repair_legacy"),
  legacyNote: label("visualContinuityLegacyNote", "unverifiable_legacy"),
  noCandidates: label("visualContinuityNoCandidates", "no_candidate"),
  failedAction: label("visualContinuityActionFailed", "action_failed"),
  summaryReady: label("visualContinuitySummaryReady", "verified"),
  summaryPending: label("visualContinuitySummaryPending", "pending_evidence"),
  summaryAdopt: label("visualContinuitySummaryAdopt", "pending_adoption"),
  summaryAwaitingGate: label("visualContinuitySummaryAwaitingGate", "visual_gate_unavailable"),
  summaryBlocked: label("visualContinuitySummaryBlocked", "blocked"),
  summaryLegacy: label("visualContinuitySummaryLegacy", "unverifiable_legacy"),
  summaryStale: label("visualContinuitySummaryStale", "stale"),
  summaryFailed: label("visualContinuitySummaryFailed", "candidate_visual_mismatch"),
  summaryUnavailable: label("visualContinuitySummaryUnavailable", "closure_unavailable"),
  nextPending: label("visualContinuityNextPending", "generate_then_select"),
  nextAdopt: label("visualContinuityNextAdopt", "select_candidate"),
  nextAwaitingGate: label("visualContinuityNextAwaitingGate", "review_then_select"),
  nextBlocked: label("visualContinuityNextBlocked", "see_advanced"),
  nextLegacy: label("visualContinuityNextLegacy", "repair_legacy"),
  nextStale: label("visualContinuityNextStale", "regenerate_from_frontier"),
  nextFailed: label("visualContinuityNextFailed", "regenerate"),
  nextUnavailable: label("visualContinuityNextUnavailable", "generate_missing_references"),
  visionHint: label("visualContinuityVisionHint", "configure_vision_model"),
  adopt: label("visualContinuityAdopt", "select_candidate"),
  advanced: label("visualContinuityAdvanced", "advanced"),
  history: label("visualContinuityHistory", "history"),
} as const satisfies Record<string, VisualContinuityLabel>;

/** 标签概念名；界面按名字取标签，不直接读 `VISUAL_CONTINUITY_LABELS`。 */
export type VisualContinuityLabelName = keyof typeof VISUAL_CONTINUITY_LABELS;

/** 按概念名取当前语言的标签；字典缺这个 key 时回退到稳定机器码。 */
export function visualContinuityText(t: Dict, name: VisualContinuityLabelName): string {
  const entry = VISUAL_CONTINUITY_LABELS[name];
  return visualContinuityLabel(t, entry.key, entry.token);
}

/** 摘要徽标的状态；`ready` 之外都是「还差一步」或需要处理。 */
export type VisualContinuitySummaryState =
  | "blocked"
  | "legacy"
  | "failed"
  | "stale"
  | "pending"
  | "adopt"
  | "awaiting_gate"
  | "unavailable"
  | "ready";

/** 一张卡片默认只显示的内容：一个状态徽标、一句下一步，以及可选的视觉模型提示与「采用」入口。 */
export interface VisualContinuitySummary {
  state: VisualContinuitySummaryState;
  labelName: VisualContinuityLabelName;
  nextStepName: VisualContinuityLabelName | null;
  /** 门禁因缺视觉模型而 unavailable：提示去设置里配置带视觉能力的文本模型。 */
  visionHint: boolean;
  /** 摘要里直接给「采用」的候选 id；没有可采用的候选时为 null。 */
  adoptCandidateId: string | null;
}

/**
 * 把读模型一张卡的事实压成默认可见的一行摘要（D-041 / D-062）：不暴露机器码与 id，只回答「现在是什么状态、
 * 下一步做什么」。优先级固定：当前阻断 > 旧数据 > 门禁失败 > 已过期 > 待验证（新建、无候选）> 候选待采用 >
 * 门禁暂无法校验 > 闭包算不出 > 已验证。旧失败（`blockedHistory`）不参与判定，只在「高级」里显示。
 */
export function summarizeVisualContinuity(item: VisualContinuityItemView): VisualContinuitySummary {
  const effective = item.candidates.find(
    (candidate) => candidate.candidateId === item.effectiveCandidateId,
  );
  const adoptable =
    effective !== undefined &&
    (effective.selection === "allowed" || effective.selection === "confirmation_required");
  // 视觉门禁没法出结论（缺视觉模型 / 没跑）：只对已有候选的目标提示，新建对象还没到这一步。
  const visionHint =
    item.gateStatus === "unavailable" || item.codes.includes("visual_gate_unavailable");
  const make = (
    state: VisualContinuitySummaryState,
    labelName: VisualContinuityLabelName,
    nextStepName: VisualContinuityLabelName | null,
  ): VisualContinuitySummary => ({
    state,
    labelName,
    nextStepName,
    visionHint,
    adoptCandidateId: state === "adopt" && effective ? effective.candidateId : null,
  });
  if (item.blocked) return make("blocked", "summaryBlocked", "nextBlocked");
  if (item.legacy) return make("legacy", "summaryLegacy", "nextLegacy");
  if (item.gateStatus === "fail") return make("failed", "summaryFailed", "nextFailed");
  if (item.stale?.status === "stale") return make("stale", "summaryStale", "nextStale");
  if (item.pendingEvidence) return make("pending", "summaryPending", "nextPending");
  if (adoptable) return make("adopt", "summaryAdopt", "nextAdopt");
  if (item.gateStatus === "unavailable" || item.gateStatus === "warn") {
    return make("awaiting_gate", "summaryAwaitingGate", "nextAwaitingGate");
  }
  if (item.closureCode) return make("unavailable", "summaryUnavailable", "nextUnavailable");
  return make("ready", "summaryReady", null);
}

/** 摘要徽标配色：只用登记的 status 三元组，`ready` 用 success，需要处理的用 awaiting / warning / danger。 */
export const SUMMARY_CHIP_CLASS: Record<VisualContinuitySummaryState, string> = {
  ready: "bg-status-success-soft text-status-success-fg border-status-success-border",
  pending: "bg-status-awaiting-soft text-status-awaiting-fg border-status-awaiting-border",
  adopt: "bg-status-awaiting-soft text-status-awaiting-fg border-status-awaiting-border",
  awaiting_gate: "bg-status-awaiting-soft text-status-awaiting-fg border-status-awaiting-border",
  legacy: "bg-status-awaiting-soft text-status-awaiting-fg border-status-awaiting-border",
  stale: "bg-status-warning-soft text-status-warning-fg border-status-warning-border",
  unavailable: "bg-chip text-fg-muted",
  failed: "bg-status-danger-soft text-status-danger-fg border-status-danger-border",
  blocked: "bg-status-danger-soft text-status-danger-fg border-status-danger-border",
};

/**
 * 机器码的人话：只在字典里登记了 `visualContinuityCode_<code>` 才返回，否则返回 null——
 * 默认可见区不能退回显示原始码，调用方拿到 null 就用通用文案。
 */
export function humanCodeText(t: Dict, code: string): string | null {
  // 统一诊断码映射优先（连续性、引用容量等的白话归 `diagnosticCodeText`），再回落面板自己的词条。
  const unified = knownDiagnosticCodeText(code, t);
  if (unified) return unified;
  const table = t as unknown as Record<string, unknown>;
  const value = table[codeKey(code)];
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * gate 的七种取值在界面上必须能区分：`unavailable` 与旧数据行都不许借用绿色 pass 的样式。
 *
 * §2.4 / D-006：每个取值落到一组登记的 status 三元组（`-soft` 底 + `-fg` 文字 + `-border` 描边）。
 * `manual` 与 `legacy_unverifiable` 不是五态机里的状态，而是「要用户确认或修复」的行，所以取 awaiting
 * 中性色，与绿色 pass 保持距离。
 */
export const GATE_CHIP_CLASS: Record<VisualContinuityGateStatus, string> = {
  pass: "bg-status-success-soft text-status-success-fg border-status-success-border",
  warn: "bg-status-warning-soft text-status-warning-fg border-status-warning-border",
  fail: "bg-status-danger-soft text-status-danger-fg border-status-danger-border",
  unavailable: "bg-chip text-fg-muted",
  manual: "bg-status-awaiting-soft text-status-awaiting-fg border-status-awaiting-border",
  legacy_unverifiable:
    "bg-status-awaiting-soft text-status-awaiting-fg border-status-awaiting-border",
  none: "bg-chip text-fg-subtle",
};

/**
 * §2.4 queued / 中性：`fresh` 不带风险信号，用中性底；`stale` 是唯一可行动的告警；`unverifiable`
 * 要用户确认或修复，按 §7.8 的 awaiting 口径着色（D-017）。
 */
export const STALE_CHIP_CLASS: Record<ContinuityStalenessStatus, string> = {
  fresh: "bg-chip text-fg-muted",
  stale: "bg-status-warning-soft text-status-warning-fg border-status-warning-border",
  unverifiable: "bg-status-awaiting-soft text-status-awaiting-fg border-status-awaiting-border",
};

/**
 * §2.6 的分类色只允许用在 14px 以下的类型字形、时间线轨条与其图例，不得用于行背景、按钮、状态与标题，
 * 所以载体 chip 改按语义取 §2.4 的状态三元组：已携带（success）、未核实 / 缺失（awaiting）、未携带
 * （danger）、中性文字（queued）。
 */
export const CARRIER_CHIP_CLASS: Record<VisualContinuityCarrierKind, string> = {
  reference: "bg-status-success-soft text-status-success-fg border-status-success-border",
  keyframe: "bg-status-success-soft text-status-success-fg border-status-success-border",
  text: "bg-chip text-fg-muted",
  keyframe_discharge_unverified:
    "bg-status-awaiting-soft text-status-awaiting-fg border-status-awaiting-border",
  not_carried: "bg-status-danger-soft text-status-danger-fg border-status-danger-border",
  unverifiable: "bg-chip text-fg-muted",
};

/** gate 状态 → 标签概念；未列出的取值（`none`）落到 `gateNone`。 */
export function gateStatusLabelName(status: VisualContinuityGateStatus): VisualContinuityLabelName {
  switch (status) {
    case "pass":
      return "gatePass";
    case "warn":
      return "gateWarn";
    case "fail":
      return "gateFail";
    case "manual":
      return "gateManual";
    case "legacy_unverifiable":
      return "gateLegacy";
    case "unavailable":
      return "gateUnavailable";
    default:
      return "gateNone";
  }
}

/** 载体种类 → 标签概念；未列出的取值落到 `carrierUnverifiable`。 */
export function carrierLabelName(kind: VisualContinuityCarrierKind): VisualContinuityLabelName {
  switch (kind) {
    case "reference":
      return "carrierReference";
    case "keyframe":
      return "carrierKeyframe";
    case "text":
      return "carrierText";
    case "keyframe_discharge_unverified":
      return "carrierKeyframeUnverified";
    case "not_carried":
      return "carrierNotCarried";
    default:
      return "carrierUnverifiable";
  }
}

/** 失效状态 → 标签概念；只认 `stale` / `fresh`，其余（含新增取值）按不可核实展示。 */
export function staleStatusLabelName(status: ContinuityStalenessStatus): VisualContinuityLabelName {
  if (status === "stale") return "staleStale";
  if (status === "fresh") return "staleFresh";
  return "staleUnverifiable";
}

/** 选中许可 → 标签概念；只认 `allowed` / `confirmation_required` / `already_selected`，其余按受阻展示。 */
export function selectionLabelName(
  selection: VisualContinuitySelection,
): VisualContinuityLabelName {
  switch (selection) {
    case "allowed":
      return "selectionAllowed";
    case "confirmation_required":
      return "selectionConfirmRequired";
    case "already_selected":
      return "selectionAlreadySelected";
    default:
      return "selectionBlocked";
  }
}

/**
 * 机器码是共享契约（D-017），所以页面先按码本身展示；T037 补的翻译放在
 * `visualContinuityCode_<code>` 下。
 */
export function codeKey(code: string): string {
  return `visualContinuityCode_${code}`;
}

/** 机器码的本地化文案；字典缺 key 时原样返回码本身。 */
export function codeText(t: Dict, code: string): string {
  return visualContinuityLabel(t, codeKey(code), code);
}

/**
 * 内容哈希 / 指纹的短展示形式：超过 `length` 就截断。
 *
 * null、空串和空指纹都返回 null，调用方据此整块不渲染；默认 12 个字符，够人眼比对又不挤卡片。
 */
export function shortFingerprint(value: string | null, length = 12): string | null {
  if (!value) return null;
  return value.length <= length ? value : value.slice(0, length);
}

/**
 * 「高级」区里枚举值的本地化：按 `<prefix><值>` 取字典，取不到（含将来新增的取值）一律退回通用的「其他」，
 * 绝不显示原始 token；token 本身只允许留在 `data-*` 里供测试与排障。
 */
function enumText(t: Dict, prefix: string, value: string | null | undefined): string {
  const other = visualContinuityLabel(t, "visualContinuityOther", "—");
  if (!value) return other;
  return visualContinuityLabel(t, `${prefix}${value}`, other);
}

/** 目标 / 重生成节点种类（资产、分镜、视频轨……）。 */
export function targetKindText(t: Dict, kind: string): string {
  return enumText(t, "visualContinuityKind_", kind);
}

/** 材料语义角色（首帧、场景、身份……），复用 `continuityMaterialRole_*` 的既有译文。 */
export function materialRoleText(t: Dict, role: string | null | undefined): string {
  return enumText(t, "continuityMaterialRole_", role);
}

/** 重生成节点的原因（`material_source` / `target`）。 */
export function regenerationReasonText(t: Dict, reason: string): string {
  return enumText(t, "visualContinuityRegenReason_", reason);
}

/** 候选的生成状态。 */
export function candidateStateText(t: Dict, state: string): string {
  return enumText(t, "visualContinuityCandidateState_", state);
}

/** 候选快照里的请求模式，复用 `continuityCarrierMode_*` 的既有译文。 */
export function candidateModeText(t: Dict, mode: string | null): string {
  return enumText(t, "continuityCarrierMode_", mode);
}

/**
 * 主体（资产 id）显示成资产名：名字目录里没有就显示本地化的「未命名资产」，不退回 `ast_…`。
 * 名字目录由制作页传入（本集资产加项目资产名查询），面板自己不取数。
 */
export function subjectNameText(
  t: Dict,
  subjectId: string,
  assetNames: ReadonlyMap<string, string> | undefined,
): string {
  const name = assetNames?.get(subjectId)?.trim();
  return name || visualContinuityLabel(t, "visualContinuityUnnamedAsset", "—");
}
