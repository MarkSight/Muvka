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
 * @see docs/designs/2026-09-25-视觉规范.md（§2.4 登记语义色、§2.6 登记分类色、D-006 状态五态）
 */

import type { Dict } from "@/lib/i18n/dictionaries";
import type { ContinuityStalenessStatus } from "@/lib/server/continuityStaleness";
import type {
  VisualContinuityCarrierKind,
  VisualContinuityGateStatus,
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
} as const satisfies Record<string, VisualContinuityLabel>;

/** 标签概念名；界面按名字取标签，不直接读 `VISUAL_CONTINUITY_LABELS`。 */
export type VisualContinuityLabelName = keyof typeof VISUAL_CONTINUITY_LABELS;

/** 按概念名取当前语言的标签；字典缺这个 key 时回退到稳定机器码。 */
export function visualContinuityText(t: Dict, name: VisualContinuityLabelName): string {
  const entry = VISUAL_CONTINUITY_LABELS[name];
  return visualContinuityLabel(t, entry.key, entry.token);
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
