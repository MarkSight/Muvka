import type { Dict } from "@/lib/i18n/dictionaries";
import type { ContinuityStalenessStatus } from "@/lib/server/continuityStaleness";
import type {
  VisualContinuityCarrierKind,
  VisualContinuityGateStatus,
  VisualContinuitySelection,
} from "@/lib/server/visualContinuityView";

/**
 * Presentation vocabulary for the production page's visual-consistency panel
 * (T-E06-F03-036).
 *
 * Every user-visible string is resolved through `visualContinuityLabel`, which
 * prefers the dictionary key when the locale table already carries it and falls
 * back to the STABLE MACHINE TOKEN otherwise (never to English prose). The keys
 * this module asks for are reported to the i18n owner (T-E06-F04-037); until
 * they land, the panel shows the same stable codes the server produced, which
 * is exactly the contract the page must not paraphrase.
 */

/** Resolve an optional dictionary key; fall back to the stable machine token. */
export function visualContinuityLabel(t: Dict, key: string, fallback: string): string {
  const table = t as unknown as Record<string, unknown>;
  const value = table[key];
  return typeof value === "string" && value.trim() ? value : fallback;
}

/** One label concept: the dictionary key T037 should add, and today's token. */
export interface VisualContinuityLabel {
  key: string;
  token: string;
}

const label = (key: string, token: string): VisualContinuityLabel => ({ key, token });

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

export type VisualContinuityLabelName = keyof typeof VISUAL_CONTINUITY_LABELS;

export function visualContinuityText(t: Dict, name: VisualContinuityLabelName): string {
  const entry = VISUAL_CONTINUITY_LABELS[name];
  return visualContinuityLabel(t, entry.key, entry.token);
}

/**
 * The four gate states are visually distinct, and neither `unavailable` nor a
 * legacy row ever borrows the success pass treatment.
 *
 * §2.4 / D-006: every state resolves to a registered status triple
 * (`-soft`底 + `-fg` 文字 + `-border` 描边). `manual` and
 * `legacy_unverifiable` are not five-state machine states — they are rows the
 * user must still confirm or repair — so they take `awaiting` (青) and stay
 * visually separate from the green `pass`.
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
 * §2.4 queued/中性: `fresh` carries no risk signal, so it stays neutral;
 * `stale` is the only actionable warning; `unverifiable` needs the user to
 * confirm or repair, which is §7.8's `awaiting` reading (D-017).
 */
export const STALE_CHIP_CLASS: Record<ContinuityStalenessStatus, string> = {
  fresh: "bg-chip text-fg-muted",
  stale: "bg-status-warning-soft text-status-warning-fg border-status-warning-border",
  unverifiable: "bg-status-awaiting-soft text-status-awaiting-fg border-status-awaiting-border",
};

/**
 * §2.6 分类色 is reserved for 14px 以下的类型字形、时间线轨条与其图例 and may not
 * be used for 行背景/按钮/状态/标题 — so the carrier chips use the §2.4 status
 * triples by meaning instead: carried (success), unverified/absent
 * (awaiting), not carried (danger), neutral text (queued).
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

export function staleStatusLabelName(status: ContinuityStalenessStatus): VisualContinuityLabelName {
  if (status === "stale") return "staleStale";
  if (status === "fresh") return "staleFresh";
  return "staleUnverifiable";
}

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
 * Machine codes are the shared contract (D-017), so the page renders the code
 * itself; T037 supplies the translated form under `visualContinuityCode_<code>`.
 */
export function codeKey(code: string): string {
  return `visualContinuityCode_${code}`;
}

export function codeText(t: Dict, code: string): string {
  return visualContinuityLabel(t, codeKey(code), code);
}

/** A short, stable display form for a content hash or fingerprint. */
export function shortFingerprint(value: string | null, length = 12): string | null {
  if (!value) return null;
  return value.length <= length ? value : value.slice(0, length);
}
