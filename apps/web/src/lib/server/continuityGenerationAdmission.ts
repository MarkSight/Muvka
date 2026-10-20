/**
 * 所有生成入口共享的连续性准入门：一次生成请求能否派发、是否要先人工确认、还是必须拒绝。
 *
 * 资产图（D-010）、分镜图（D-011）与视频轨（D-012）由同一个只读函数回答同一个问题（D-009 / D-014 /
 * D-016 / D-017）。页面 route、Agent tool 与 promo/batch 都在任务中心之前调这里，判定不能按入口各自放松
 * （改 `reason`、把 `confirmed` 写成字符串、批处理重试都不行）。
 *
 * 组合了什么（只消费，不重算）：
 * - 分集自身的执行策略，来自 `admitEpisodeContinuity`（`off | warn | block_deterministic` 与确定性、
 *   不可验证的规则集由那边负责）；
 * - D-010 身份策略，来自 `planAssetGeneration`（`initial | preserve_identity | replace_identity` 及证据）；
 * - D-009 预检 CarrierPlan，经导出的生产 profile 解析器 `resolveCapabilityProfile` 解析、由
 *   `planContinuityCarriers` 判定——这里给的是计划中的载体，审计证明的是已冻结的载体；
 * - D-014 目标当前产物的冻结视觉 gate 证据，来自 `resolveMediaCandidateGateEvidence`。
 *
 * 明确不做：不建任务、不入队、不计费、不调 provider/vision/ffmpeg、不写策略、不冻结快照，也不做第二套
 * 提示词编译。只读已落库的行，所以结果确定且无副作用。
 *
 * 确认契约（D-017）：`confirmed` 必须是真布尔 `true`，且 `actor`、`reason` 都非空白，才算一次确认；不做
 * 字符串转换、不认真值对象、没有默认值。确定性阻断——分集准入判 `blocked`、载体计划失败
 * （`reference_unavailable`、`reference_capacity_insufficient`）或 gate 判 `fail`
 * （`candidate_visual_mismatch`）——任何确认都绕不过；`unavailable`（分集读模型读不出来）永不变 ready。
 *
 * 导入图：只引 `@muvka/db`、`@muvka/shared`、`@muvka/providers`（叶子包）与
 * `continuityAudit` 已引入的模块；不引 `workers.ts` 与 promo/batch 流水线——从这里引 worker 辅助函数曾
 * 形成导入环 `continuityAudit → workers → skills → context → promoBatchOrchestrator →
 * promoBatchCommands → promoClipPipeline → continuityAdmission → continuityAudit`，让无关测试在导入期
 * 就失败。provider 部署事实与已校验的关键帧都改由入参传入。
 *
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现表写入
 * 的调用形态。
 *
 * @see docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md（D-009、D-010、D-014、D-016、D-017）
 */
import { createHash } from "node:crypto";
import {
  type MuvkaDb,
  assets,
  derivedAssets,
  mediaAssetVersions,
  mediaCandidates,
  scriptEpisodes,
  storyboards,
  videoCandidates,
  videoTracks,
} from "@muvka/db";
import {
  type CarrierPlanReduction,
  type ContinuityCarrierPlan,
  type ContinuityKeyframeCandidate,
  type ResolveCapabilityProfileInput,
  planContinuityCarriers,
  resolveCapabilityProfile,
} from "@muvka/providers";
import {
  type CapabilityProfile,
  type ContinuityAdmissionDecision,
  type ContinuityAuditCode,
  type ContinuityAuditItem,
  type ContinuityAuditResult,
  type ContinuityErrorCode,
  type GenerationMode,
  type MaterialManifest,
  type MaterialRef,
  validateCapabilityProfile,
} from "@muvka/shared";
import { canonicalJsonStringify } from "@muvka/shared/canonicalJson";
import { and, desc, eq } from "drizzle-orm";
import { type AssetGenerationPlan, planAssetGeneration } from "./assetGenerationPolicy";
import { admitEpisodeContinuity } from "./continuityAdmission";
import {
  type ContinuityReferenceFact,
  resolveStoryboardContinuityReferences,
  resolveVideoTrackContinuityReferences,
} from "./continuityResolver";
import { continuityMaterialId } from "./continuityStaleness";
import { type DomainResult, domainFailure, domainSuccess } from "./dataObjects/contracts";
import {
  type MediaCandidateGateEvidence,
  type MediaCandidateGateStatus,
  resolveMediaCandidateGateEvidence,
} from "./mediaCandidates";
import { contentHashForLocation } from "./mediaContentHash";

// ── 稳定判定码与阶段 ───────────────────────────────────────────────────────────────

/**
 * 设计「失败语义」表里的七个稳定判定码，外加 `unverifiable_attributes`（天气 / 时间 / 服装 / 伤势等属性无法核验，
 * 与遗留数据 `unverifiable_legacy` 区分，2026-10-06 用户裁决只修标注不改确认要求），页面、Agent 与批处理对外说同一个字符串（D-017）。
 * 审计层更细的规则码（`continuity_missing_image`、`continuity_weather_unverifiable` 等）在
 * `projectAuditCode` 里投影到这个封闭集合，不再对外露出第二套词汇。
 */
export const CONTINUITY_GENERATION_DECISION_CODES = [
  "candidate_visual_mismatch",
  "reference_capacity_insufficient",
  "reference_unavailable",
  "ambiguous_identity",
  "continuity_state_conflict",
  "visual_gate_confirmation_required",
  "unverifiable_attributes",
  "unverifiable_legacy",
] as const;
/** 七个判定码的字面量联合，来自上面的常量数组。 */
export type ContinuityGenerationDecisionCode =
  (typeof CONTINUITY_GENERATION_DECISION_CODES)[number];

/**
 * 多个判定码同时成立时的确定性优先级：数组靠前者赢，命中哪一层写在 `details.stage` 里。
 * 分组与各 finding 的 `status`/`confirmable` 一致：先是确定性阻断（`candidate_visual_mismatch`、
 * `reference_capacity_insufficient`、`reference_unavailable`、`ambiguous_identity`、
 * `continuity_state_conflict`），再是可确认项，最后是 legacy 不可验证兜底。改顺序等于换对外错误码。
 */
const DECISION_CODE_PRIORITY: readonly ContinuityGenerationDecisionCode[] = [
  "candidate_visual_mismatch",
  "reference_capacity_insufficient",
  "reference_unavailable",
  "ambiguous_identity",
  "continuity_state_conflict",
  "visual_gate_confirmation_required",
  "unverifiable_attributes",
  "unverifiable_legacy",
];

/** 哪一层证出了这个判定。稳定字符串，可以直接给 UI 与 Agent 展示。 */
export type ContinuityGenerationStage =
  | "none"
  | "episode_unresolved"
  | "episode_read_model"
  | "episode_audit"
  | "identity_policy"
  | "carrier_plan"
  | "visual_gate";

/** 产出一条 finding 的来源层：`ContinuityGenerationStage` 去掉 `none`（ready 时没有来源）。 */
export type ContinuityGenerationFindingSource = Exclude<ContinuityGenerationStage, "none">;

/**
 * 支撑判定的单条事实。`confirmable` 是关键字段：人工能接受的事实显式标出，其余都是硬阻断。
 */
export interface ContinuityGenerationFinding {
  code: ContinuityGenerationDecisionCode;
  source: ContinuityGenerationFindingSource;
  /** `blocked` 是已证明不可用，其余三种都只是「缺证据」。 */
  status: "blocked" | "warning" | "unverifiable" | "unavailable";
  determinism: "deterministic" | "unverifiable";
  /** 只有在严格确认可以把这条 finding 变成 `ready` 时才为 true。 */
  confirmable: boolean;
  message: string;
  /** 给 UI/Agent 的事实（不含路径、token、密钥）；会被合并进结果的 `details`。 */
  details: Record<string, unknown>;
}

// ── 输入 ─────────────────────────────────────────────────────────────────────

/** 准入目标：资产族（asset/derived_asset）与分集内目标（storyboard/video_track）。 */
export type ContinuityGenerationTarget =
  | {
      kind: "asset";
      assetId: string;
      /** D-010：已有 canonical image 后默认 `preserve_identity`。 */
      requestedMode?: "preserve_identity" | "replace_identity";
      /** 替换 canonical 选择时的乐观守卫（D-010）。 */
      expectedSelectedCandidateId?: string | null;
    }
  | {
      kind: "derived_asset";
      derivedAssetId: string;
      requestedMode?: "preserve_identity" | "replace_identity";
      expectedSelectedCandidateId?: string | null;
    }
  | { kind: "storyboard"; storyboardId: string }
  | { kind: "video_track"; videoTrackId: string };

/** 一次准入请求。所有字段都可能是外部输入，除 `target`/`projectId` 外都按可选处理。 */
export interface ContinuityGenerationAdmissionInput {
  /** 隔离边界：目标行、分集、候选与 profile 事实都必须属于该项目。 */
  projectId: string;
  target: ContinuityGenerationTarget;
  /**
   * 审计的分集范围。默认取目标自身带的分集；显式传入的 id 必须属于本项目，且必须拥有该目标，
   * 否则按 `not_found` / `invalid_relation` 失败。
   */
  episodeId?: string | null;
  /** 严格布尔：`"true"`、`1`、`{}` 都不算确认。 */
  confirmed?: unknown;
  /** 与 `confirmed === true` 同时提供；记录谁接受了这条 finding。 */
  actor?: unknown;
  /** 与 `confirmed === true` 同时提供；记录接受的理由。 */
  reason?: unknown;
  /**
   * 生产部署事实，交给导出的生产 profile 解析器解析。不传表示本请求没有可证明的载体计划；当前仓库的页面
   * route、Agent 与 promo 入口都不传，容量判定实际发生在 worker 侧。
   */
  capabilityProfileInput?: ResolveCapabilityProfileInput | null;
  /** 已经准入过的 profile；图片部署在别处解析自己的 profile。 */
  capabilityProfile?: CapabilityProfile | null;
  /** 作为首帧载体候选的、已校验的分镜关键帧（D-009）。 */
  keyframe?: ContinuityKeyframeCandidate | null;
}

// ── 结果 ─────────────────────────────────────────────────────────────────────

/** 目标当前产物的冻结视觉 gate 事实（六态：`pass | manual | warn | unavailable | fail | legacy_unverifiable`）。 */
export interface ContinuityGenerationGateFact {
  candidateKind: "media_candidate" | "video_candidate";
  candidateId: string;
  status: MediaCandidateGateStatus;
  /** true 表示 gate 证据绑定的指纹已与候选当前的 body/snapshot 不符，这种行按 `unavailable` 处理。 */
  stale: boolean;
  /** 取证用的 delivery gate run id，没有 run 时为 null。 */
  runId: string | null;
}

/** 一次准入的结果。`decision`/`code`/`findings` 是判定本身，其余字段是给 UI 与调用方的事实。 */
export interface ContinuityGenerationAdmissionResult {
  projectId: string;
  targetKind: ContinuityGenerationTarget["kind"];
  targetId: string;
  /** 实际用于审计的分集；目标不属于任何分集时为 null。 */
  episodeId: string | null;
  /** 与分集准入同一套四态（D-017）。 */
  decision: ContinuityAdmissionDecision;
  /** 稳定判定码；恰好 `decision === "ready"` 时为 null。 */
  code: ContinuityGenerationDecisionCode | null;
  requiresConfirmation: boolean;
  /**
   * 给 UI/Agent 展示的事实：`stage`、`episodeId`、`auditStatus`、主导审计项、主 finding 的 details，
   * 以及调用方还需要补的输入键。不含路径、token 与密钥。
   */
  details: Record<string, unknown>;
  /** 本层在分集审计之外证出的全部事实，顺序固定（身份策略 → 载体计划 → 视觉 gate）。 */
  findings: ContinuityGenerationFinding[];
  confirmation: {
    required: boolean;
    /** true 表示没有缺失或过期的确认输入。 */
    satisfied: boolean;
    /** 还缺的输入键，已排序。 */
    pending: string[];
  };
  /** 消费到的分集级判定；读不出来时为 null（读不出来的原因见 `details.readModelReason`）。 */
  episode: {
    decision: ContinuityAdmissionDecision;
    requiresConfirmation: boolean;
    errorCode: ContinuityErrorCode | null;
    audit: ContinuityAuditResult;
  } | null;
  /** D-010 身份计划；身份策略放行时存在。 */
  identityPlan: AssetGenerationPlan | null;
  /** D-009 预检载体计划；提供了能力事实时存在。 */
  carrierPlan: ContinuityCarrierPlan | null;
  /** 载体计划所依据的 profile。 */
  profile: CapabilityProfile | null;
  /** D-014 目标当前产物的证据；没有产物时为 null。 */
  gate: ContinuityGenerationGateFact | null;
}

// ── 准入 ─────────────────────────────────────────────────────────────────────

/**
 * 准入（或拒绝）一次受连续性管理的生成请求，返回四态判定与支撑它的全部证据。
 *
 * 只读、结果确定；调用方自己决定拿结果做什么，并拥有建任务、计费与写策略的职责。
 * 失败用 `DomainResult` 返回而不是抛异常：`invalid_input`（缺 projectId/target、id 为空、两种能力入参
 * 同时提供）、`not_found`（目标或显式分集不属于本项目，跨项目 id 一律按不存在处理）、`invalid_relation`
 * （显式分集不拥有该目标）。判定为 `blocked`/`requires_confirmation`/`unavailable` 时仍是成功返回。
 */
export function admitContinuityGeneration(
  db: MuvkaDb,
  input: ContinuityGenerationAdmissionInput,
): DomainResult<ContinuityGenerationAdmissionResult> {
  const projectId = trimOrNull(input?.projectId);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");

  const resolved = resolveTargetFacts(db, projectId, input?.target);
  if (!resolved.ok) return resolved.failure;
  const target = resolved.value;

  const scope = resolveEpisodeScope(db, projectId, target, input?.episodeId);
  if (!scope.ok) return scope.failure;
  const episodeId = scope.episodeId;

  const confirmation = readConfirmation(input);
  // 分集准入按「确认契约是否完整」驱动：只有 `confirmed: true` 而缺 actor/reason 时什么都不算确认过。
  const episodeAdmission = episodeId
    ? admitEpisodeContinuity(db, {
        projectId,
        episodeId,
        confirmed: confirmation.satisfied,
      })
    : null;
  const episode = episodeAdmission?.ok ? episodeAdmission.value : null;
  const episodeFailure = episodeId !== null && episodeAdmission !== null && !episodeAdmission.ok;

  // D-010 身份策略（资产与衍生资产的图片生成）。
  const identity = admitIdentity(db, projectId, target, confirmation);
  // D-009 预检载体计划，按编译出的闭包证明。
  const carrier = planCarrier(db, projectId, target, input, identity.plan);
  if (!carrier.ok) return carrier.failure;
  // D-014 目标当前产物（本目标已经带着的输出）的冻结 gate。
  const gate = resolveTargetGate(db, projectId, target);

  const findings = [...identity.findings, ...carrier.findings, ...gate.findings];
  const pending = [...new Set([...confirmation.pending, ...identity.pending])].sort();
  const confirmationSatisfied = pending.length === 0;

  // 判定顺序即优先级：分集读不出来 → unavailable；确定性阻断（本层的硬阻断或分集判 blocked）→
  // blocked；分集要确认或本层有可确认 finding → requires_confirmation；其余才是 ready。
  const episodeUnreadable =
    episodeId !== null
      ? episode === null || episode.decision === "unavailable"
      : episodeScopeRequired(target);
  const episodeBlocked = episode?.decision === "blocked";
  const hardBlock = findings.find(
    (finding) => !finding.confirmable && finding.status === "blocked",
  );
  const episodeNeedsConfirmation =
    episode?.decision === "requires_confirmation" && !confirmationSatisfied;
  const proofNeedsConfirmation = !confirmationSatisfied && findings.some((f) => f.confirmable);

  let decision: ContinuityAdmissionDecision;
  if (episodeUnreadable) decision = "unavailable";
  else if (hardBlock !== undefined || episodeBlocked) decision = "blocked";
  else if (episodeNeedsConfirmation || proofNeedsConfirmation) decision = "requires_confirmation";
  else decision = "ready";

  const code = pickDecisionCode({ decision, findings, audit: episode?.audit ?? null });
  const stage = pickStage({
    decision,
    code,
    findings,
    episodeId,
    episodeFailure,
    episodeDecision: episode?.decision ?? null,
  });
  const primaryFinding = findings.find((finding) => finding.code === code) ?? null;

  return domainSuccess(
    buildResult({
      projectId,
      target,
      episodeId,
      enforcement: episodeId
        ? db
            .select({ value: scriptEpisodes.continuityEnforcement })
            .from(scriptEpisodes)
            .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
            .get()?.value
        : null,
      decision,
      code,
      stage,
      findings,
      primaryFinding,
      pending,
      invalidConfirmationInputs: confirmation.invalid,
      confirmationSatisfied,
      episode,
      episodeFailure,
      identityPlan: identity.plan,
      carrierPlan: carrier.plan,
      profile: carrier.profile,
      gate: gate.gate,
    }),
  );
}

/** `buildResult` 的入参袋：判定、证据与结果字段一一对应，避免位置参数错配。 */
interface BuildResultInput {
  enforcement: string | null | undefined;
  projectId: string;
  target: TargetFacts;
  episodeId: string | null;
  decision: ContinuityAdmissionDecision;
  code: ContinuityGenerationDecisionCode | null;
  stage: ContinuityGenerationStage;
  findings: ContinuityGenerationFinding[];
  primaryFinding: ContinuityGenerationFinding | null;
  pending: string[];
  /** 提供了但类型不对的确认键（严格布尔契约）。 */
  invalidConfirmationInputs: string[];
  confirmationSatisfied: boolean;
  episode: ContinuityGenerationAdmissionResult["episode"];
  episodeFailure: boolean;
  identityPlan: AssetGenerationPlan | null;
  carrierPlan: ContinuityCarrierPlan | null;
  profile: CapabilityProfile | null;
  gate: ContinuityGenerationGateFact | null;
}

/**
 * 组装对外结果：`details` 放 stage、code、目标身份、审计状态、主导审计项与还缺的输入键；分集读模型读不
 * 出来时补 `readModelReason`（`target_has_no_episode` | `admission_failed` | `audit_unavailable`）；
 * 最后把主 finding 的 details 合并进去（同名的键会被主 finding 覆盖）。
 * `requiresConfirmation` 与 `confirmation.required` 都等于 `decision === "requires_confirmation"`。
 */
function buildResult(input: BuildResultInput): ContinuityGenerationAdmissionResult {
  const dominant = dominantAuditItem(input.episode?.audit ?? null);
  const confirmationWarnings = [
    ...input.findings.map(({ code, status, source, details }) => ({
      code,
      status,
      source,
      details,
    })),
    ...(input.episode?.audit.items ?? []).map(
      ({ code, status, shotId, trackId, object, details }) => ({
        code,
        status,
        source: "episode_audit",
        shotId,
        trackId,
        object,
        details,
      }),
    ),
  ];
  // 文案与枚举顺序不改变风险；对象、证据或执行策略变化必须重新确认。
  const confirmationFingerprint = createHash("sha256")
    .update(
      canonicalJsonStringify({
        projectId: input.projectId,
        targetKind: input.target.kind,
        targetId: input.target.id,
        currentPath: input.target.currentPath,
        episodeId: input.episodeId,
        enforcement: input.enforcement,
        warnings: confirmationWarnings
          .map(({ details, ...warning }) =>
            canonicalJsonStringify({
              ...warning,
              // 检查记录换 id 不代表风险改变；候选、状态和证据版本仍参与指纹。
              details: details
                ? Object.fromEntries(Object.entries(details).filter(([key]) => key !== "runId"))
                : undefined,
            }),
          )
          .sort(),
      }),
    )
    .digest("hex");
  const details: Record<string, unknown> = {
    confirmationWarnings,
    confirmationFingerprint,
    stage: input.stage,
    code: input.code,
    targetKind: input.target.kind,
    targetId: input.target.id,
    episodeId: input.episodeId,
    auditStatus: input.episode?.audit.status ?? null,
    dominantAuditItem:
      dominant === null
        ? null
        : {
            code: dominant.code,
            status: dominant.status,
            determinism: dominant.determinism ?? null,
            ...(dominant.shotId ? { shotId: dominant.shotId } : {}),
            ...(dominant.trackId ? { trackId: dominant.trackId } : {}),
            ...(dominant.object ? { object: dominant.object } : {}),
            ...(dominant.details ? { auditItemDetails: dominant.details } : {}),
          },
    pending: input.pending,
  };
  if (input.invalidConfirmationInputs.length > 0) {
    details.invalidConfirmationInputs = input.invalidConfirmationInputs;
  }
  if (input.episodeId === null) details.readModelReason = "target_has_no_episode";
  else if (input.episode === null) {
    details.readModelReason = input.episodeFailure ? "admission_failed" : "audit_unavailable";
  } else if (input.episode.decision === "unavailable") {
    details.readModelReason = "audit_unavailable";
  }
  if (input.primaryFinding) Object.assign(details, input.primaryFinding.details);
  if (input.code === "unverifiable_attributes") {
    details.unverifiableAttributes = collectUnverifiableAttributes(input.episode?.audit ?? null);
  }

  return {
    projectId: input.projectId,
    targetKind: input.target.kind,
    targetId: input.target.id,
    episodeId: input.episodeId,
    decision: input.decision,
    code: input.code,
    requiresConfirmation: input.decision === "requires_confirmation",
    details,
    findings: input.findings,
    confirmation: {
      required: input.decision === "requires_confirmation",
      satisfied: input.confirmationSatisfied,
      pending: input.pending,
    },
    episode: input.episode,
    identityPlan: input.identityPlan,
    carrierPlan: input.carrierPlan,
    profile: input.profile,
    gate: input.gate,
  };
}

// ── 确认（严格布尔，D-017） ─────────────────────────────────────────────────────────

/** 严格确认契约的读取结果；`actor`/`reason` 为 `null` 表示「没给或给的是空白」。 */
interface ConfirmationState {
  /** 入参 `confirmed` 是真布尔 `true` 才为 true（`"true"`、`1` 都落 false）。 */
  confirmed: boolean;
  actor: string | null;
  reason: string | null;
  /** 严格契约完整（boolean + actor + reason）时为 true。 */
  satisfied: boolean;
  /** 还缺的输入键，已排序。 */
  pending: string[];
  /** 给了值但类型不对的键（例如 `confirmed: "true"`），已排序。 */
  invalid: string[];
}

/**
 * 读严格确认契约：`confirmed === true` 且 `actor`、`reason` 去空白后非空，三者齐了才 `satisfied`。
 * `pending` 列出还缺的键，`invalid` 只记「给了值但不合法」的键，两者都给调用方回显用。
 */
function readConfirmation(
  input: ContinuityGenerationAdmissionInput | undefined,
): ConfirmationState {
  const pending: string[] = [];
  const invalid: string[] = [];
  const rawConfirmed = input?.confirmed;
  const confirmed = rawConfirmed === true;
  if (!confirmed) {
    pending.push("confirmed");
    if (rawConfirmed !== undefined && rawConfirmed !== null) invalid.push("confirmed");
  }
  const actor = readTextField(input?.actor);
  if (actor.value === null) {
    pending.push("actor");
    if (actor.invalid) invalid.push("actor");
  }
  const reason = readTextField(input?.reason);
  if (reason.value === null) {
    pending.push("reason");
    if (reason.invalid) invalid.push("reason");
  }
  return {
    confirmed,
    actor: actor.value,
    reason: reason.value,
    satisfied: pending.length === 0,
    pending: pending.sort(),
    invalid: invalid.sort(),
  };
}

/** 读一个必填文本输入：去空白后返回值；没给返回 `null`；给了但非字符串或全空白标 `invalid`。 */
function readTextField(value: unknown): { value: string | null; invalid: boolean } {
  if (value === undefined || value === null) return { value: null, invalid: false };
  if (typeof value !== "string") return { value: null, invalid: true };
  const trimmed = value.trim();
  return trimmed.length > 0 ? { value: trimmed, invalid: false } : { value: null, invalid: true };
}

/** 去空白后非空才返回字符串，否则 `null`；非字符串输入也返回 `null`（外部入参一律按未知类型处理）。 */
function trimOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// ── 目标解析 ───────────────────────────────────────────────────────────────────

/** 目标行解出来的事实：id 与归属、D-010 需要的资产类型/结构化 JSON，以及当前图片位置。 */
interface TargetFacts {
  kind: ContinuityGenerationTarget["kind"];
  id: string;
  /** 行自身带的分集；资产族目标没有分集，为 null。 */
  episodeId: string | null;
  /** D-010 策略认得的主体类型（资产族目标）。 */
  assetType: "character" | "scene" | "prop" | null;
  /** D-010 从里面读 `visualSpec` 的结构化 JSON。 */
  structured: Record<string, unknown> | null;
  requestedMode: "preserve_identity" | "replace_identity" | null;
  expectedSelectedCandidateId: string | null;
  /** canonical 媒体候选所属的目标族（资产族目标）。 */
  candidateTargetKind: "asset" | "derived_asset" | null;
  /** 行上的 legacy 当前图片；没有选中的候选行时用它。 */
  currentPath: string | null;
}

/**
 * 解析目标行并校验项目归属：资产族查 `assets`/`derived_assets`，分集内目标查 `storyboards`/`video_tracks`，
 * 每个查询都带 `projectId`，跨项目 id 按 `not_found` 失败。
 * 衍生资产还会回查 base 资产（必须同项目、类型受支持）；视频轨的分集先取自己的，缺失时回落到 legacy 的
 * 单分镜链接。所有失败都是 `DomainResult` 失败项，不抛异常。
 * 返回的 `failure` 已经是最终响应，调用方直接向上返回即可。
 */
function resolveTargetFacts(
  db: MuvkaDb,
  projectId: string,
  target: ContinuityGenerationTarget | undefined,
): { ok: true; value: TargetFacts } | { ok: false; failure: DomainResult<never> } {
  if (!target || typeof target !== "object") {
    return { ok: false, failure: domainFailure("invalid_input", "target is required") };
  }
  if (target.kind === "asset" || target.kind === "derived_asset") {
    const id = trimOrNull(target.kind === "asset" ? target.assetId : target.derivedAssetId);
    if (!id) return { ok: false, failure: domainFailure("invalid_input", "asset id is required") };
    const requestedMode = target.requestedMode;
    if (
      requestedMode !== undefined &&
      requestedMode !== "preserve_identity" &&
      requestedMode !== "replace_identity"
    ) {
      return { ok: false, failure: domainFailure("invalid_input", "unsupported generation mode") };
    }
    const expectedSelectedCandidateId = trimOrNull(target.expectedSelectedCandidateId);
    if (target.kind === "asset") {
      const row = db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
        .get();
      if (!row) return { ok: false, failure: notFound("Asset not found in this project") };
      const type = assetTypeOf(row.type);
      if (!type) {
        return {
          ok: false,
          failure: domainFailure(
            "invalid_input",
            `asset type ${row.type} cannot generate a continuity image`,
          ),
        };
      }
      return {
        ok: true,
        value: {
          kind: "asset",
          id,
          episodeId: null,
          assetType: type,
          structured: row.structured,
          requestedMode: requestedMode ?? null,
          expectedSelectedCandidateId,
          candidateTargetKind: "asset",
          currentPath: row.generatedImagePath ?? row.referenceImagePath ?? row.filePath ?? null,
        },
      };
    }
    const row = db
      .select()
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
      .get();
    if (!row) return { ok: false, failure: notFound("Derived asset not found in this project") };
    const base = db
      .select({
        id: assets.id,
        projectId: assets.projectId,
        type: assets.type,
        structured: assets.structured,
      })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, row.baseAssetId)))
      .get();
    // base 行是派生的前提：base 属于别的项目、或类型不受支持时，这条衍生资产承载不了视觉身份策略。
    if (!base || base.projectId !== projectId) {
      return { ok: false, failure: notFound("Derived asset base not found in this project") };
    }
    const baseType = assetTypeOf(base.type);
    if (!baseType) {
      return {
        ok: false,
        failure: domainFailure(
          "invalid_input",
          `derived asset base type ${base.type} cannot generate a continuity image`,
        ),
      };
    }
    return {
      ok: true,
      value: {
        kind: "derived_asset",
        id,
        episodeId: null,
        assetType: baseType,
        structured: base.structured,
        requestedMode: requestedMode ?? null,
        expectedSelectedCandidateId,
        candidateTargetKind: "derived_asset",
        currentPath: row.generatedImagePath ?? row.referenceImagePath ?? null,
      },
    };
  }
  if (target.kind === "storyboard") {
    const id = trimOrNull(target.storyboardId);
    if (!id)
      return { ok: false, failure: domainFailure("invalid_input", "storyboard id is required") };
    const row = db
      .select()
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
      .get();
    if (!row) return { ok: false, failure: notFound("Storyboard not found in this project") };
    return {
      ok: true,
      value: {
        kind: "storyboard",
        id,
        episodeId: row.scriptEpisodeId?.trim() || null,
        assetType: null,
        structured: null,
        requestedMode: null,
        expectedSelectedCandidateId: null,
        candidateTargetKind: null,
        currentPath: row.imagePath,
      },
    };
  }
  if (target.kind === "video_track") {
    const id = trimOrNull(target.videoTrackId);
    if (!id)
      return { ok: false, failure: domainFailure("invalid_input", "video track id is required") };
    const row = db
      .select()
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
      .get();
    if (!row) return { ok: false, failure: notFound("Video track not found in this project") };
    return {
      ok: true,
      value: {
        kind: "video_track",
        id,
        episodeId:
          row.scriptEpisodeId?.trim() || legacyEpisodeIdForTrack(db, projectId, row.storyboardId),
        assetType: null,
        structured: null,
        requestedMode: null,
        expectedSelectedCandidateId: null,
        candidateTargetKind: null,
        currentPath: row.storyboardImagePath,
      },
    };
  }
  return { ok: false, failure: domainFailure("invalid_input", "unsupported target kind") };
}

/** 统一构造 `not_found` 失败；消息里的对象名由调用方给。 */
function notFound(message: string) {
  // 跨项目的 id 就是「不存在」：所有查询都按项目隔离。
  return domainFailure("not_found", message);
}

/** 只有 character/scene/prop 三种资产类型有视觉身份，其余返回 `null`。 */
function assetTypeOf(type: string): "character" | "scene" | "prop" | null {
  return type === "character" || type === "scene" || type === "prop" ? type : null;
}

/**
 * 分集内目标（`storyboards`、`video_tracks`）必须能归属到一个分集：行上没有持久 owner 的是 legacy 数据，
 * 审计证明不了，既有入口已按 `continuity_unavailable` 拒绝。项目级资产本身没有分集，只有调用方显式指定
 * 分集时才会跑分集审计。
 */
function episodeScopeRequired(target: TargetFacts): boolean {
  return target.kind === "storyboard" || target.kind === "video_track";
}

/** legacy 的单分镜轨道链接（D-001 对旧行的读取回落）。 */
function legacyEpisodeIdForTrack(
  db: MuvkaDb,
  projectId: string,
  storyboardId: string | null,
): string | null {
  const id = trimOrNull(storyboardId);
  if (!id) return null;
  const row = db
    .select({ scriptEpisodeId: storyboards.scriptEpisodeId })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  return row?.scriptEpisodeId?.trim() || null;
}

/**
 * 定下审计用的分集：调用方没显式指定时用目标行自带的；显式指定时要求该分集属于本项目，
 * 且（目标自己有分集时）必须拥有该目标。
 * 目标不属于任何分集、调用方也没指定时返回 `episodeId: null`，由 `episodeScopeRequired` 决定要不要拒绝。
 */
function resolveEpisodeScope(
  db: MuvkaDb,
  projectId: string,
  target: TargetFacts,
  requested: unknown,
): { ok: true; episodeId: string | null } | { ok: false; failure: DomainResult<never> } {
  const episodeId = trimOrNull(requested);
  if (!episodeId) return { ok: true, episodeId: target.episodeId };
  // 显式范围必须是本项目的分集，而且必须拥有这个目标：拿别人分集的审计结果来放行是不可能的。
  const row = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!row) return { ok: false, failure: notFound("Script episode not found in this project") };
  if (target.episodeId !== null && target.episodeId !== episodeId) {
    return {
      ok: false,
      failure: domainFailure("invalid_relation", "The script episode does not own this target"),
    };
  }
  return { ok: true, episodeId };
}

// ── D-010 身份策略 ─────────────────────────────────────────────────────────────

/** 身份策略结果：计划、findings，以及调用方还得补的输入键（例如过期的候选 id）。 */
interface IdentityOutcome {
  plan: AssetGenerationPlan | null;
  findings: ContinuityGenerationFinding[];
  /** 调用方必须（重新）提供的键，例如过期的 `expectedSelectedCandidateId`。 */
  pending: string[];
}

/** 无身份目标（分镜、轨道）的固定结果：三个字段都为空，作为共享常量复用。 */
const NO_IDENTITY: IdentityOutcome = { plan: null, findings: [], pending: [] };

/**
 * 跑 D-010 身份策略：只有资产族目标有视觉身份，其余目标直接返回 `NO_IDENTITY`。
 *
 * canonical 图由「恰好一条选中的图片候选」决定；没有选中候选时用行上的当前图配媒体版本 hash，
 * 取不到唯一 hash 就等于没有 canonical。
 * 策略失败按语义分三类：`replace_confirmation_required` 与 `selected_candidate_changed` 可确认，后者还要求
 * 调用方补 `expectedSelectedCandidateId`；`visual_spec_unavailable` 是 legacy 不可验证、可确认；其余
 * （canonical 图没有内容 hash、资产类型非法）是已证明不可用，`confirmable: false`。
 */
function admitIdentity(
  db: MuvkaDb,
  projectId: string,
  target: TargetFacts,
  confirmation: ConfirmationState,
): IdentityOutcome {
  if (target.candidateTargetKind === null || target.assetType === null) return NO_IDENTITY;
  const candidates = selectedImageCandidates(db, projectId, target.candidateTargetKind, target.id);
  const canonical = canonicalImageFor(db, candidates, target.currentPath);
  // 这里用本层读出的完整确认跑策略：调用方只给了裸 `confirmed: true` 时，缺 actor/reason 的 replace 仍被拒。
  const planned = planAssetGeneration({
    asset: { id: target.id, type: target.assetType, structured: target.structured ?? {} },
    canonicalImage: canonical,
    ...(target.requestedMode ? { requestedMode: target.requestedMode } : {}),
    confirmed: confirmation.satisfied,
    expectedSelectedCandidateId: target.expectedSelectedCandidateId,
  });
  if (planned.ok) return { plan: planned.value, findings: [], pending: [] };

  const mode = target.requestedMode ?? (canonical ? "preserve_identity" : "initial");
  const details: Record<string, unknown> = {
    identityPolicy: mode,
    identityPolicyFailure: planned.code,
    canonicalCandidateId: canonical?.candidateId ?? null,
    hasCanonicalContentHash: Boolean(canonical?.contentHash),
  };
  if (
    planned.code === "replace_confirmation_required" ||
    planned.code === "selected_candidate_changed"
  ) {
    const pending =
      planned.code === "selected_candidate_changed" ? ["expectedSelectedCandidateId"] : [];
    return {
      plan: null,
      findings: [
        finding({
          code: "visual_gate_confirmation_required",
          source: "identity_policy",
          status: "warning",
          determinism: "deterministic",
          confirmable: true,
          message: planned.message,
          details,
        }),
      ],
      pending,
    };
  }
  if (planned.code === "visual_spec_unavailable") {
    // 只有 visualSpec 缺失 / 版本不受支持（早于当前策略）才是 legacy；当前版本 visualSpec 的新资产
    // 没有候选时 `planAssetGeneration` 成功、不会走到这里（读模型里记为 `pending_evidence`）。
    return {
      plan: null,
      findings: [
        finding({
          code: "unverifiable_legacy",
          source: "identity_policy",
          status: "unverifiable",
          determinism: "unverifiable",
          confirmable: true,
          message: planned.message,
          details,
        }),
      ],
      pending: [],
    };
  }
  // `reference_unavailable`（canonical 图没有内容 hash）与 `invalid_asset_type` 是已证明不可用：
  // 任何确认都放不过。
  return {
    plan: null,
    findings: [
      finding({
        code: "reference_unavailable",
        source: "identity_policy",
        status: "blocked",
        determinism: "deterministic",
        confirmable: false,
        message: planned.message,
        details,
      }),
    ],
    pending: [],
  };
}

/**
 * 取目标当前选中的图片候选：`mediaKind = "image"` 且 `selected = true`，按选中时间倒序（最新在前）。
 * 查询带 `projectId`（跨项目查不到）。正常只有一条；多于一条时 `canonicalImageFor` 判为不可确定，不挑一条。
 */
function selectedImageCandidates(
  db: MuvkaDb,
  projectId: string,
  targetKind: "asset" | "derived_asset" | "storyboard",
  targetId: string,
) {
  return db
    .select()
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
    .orderBy(desc(mediaCandidates.selectedAt), desc(mediaCandidates.createdAt))
    .all();
}

/**
 * canonical 图是 D-010 策略钉住的那一张。恰好一条选中的候选获胜（选择 owner 自己的规则）；否则用行上的
 * 当前图加媒体版本 hash，位置取不到唯一 hash 时返回 `null` —— 策略会据此拒绝请求，而不是替用户猜一个身份。
 */
function canonicalImageFor(
  db: MuvkaDb,
  candidates: ReadonlyArray<{ id: string; filePath: string | null }>,
  currentPath: string | null,
): { candidateId: string | null; contentHash: string | null } | null {
  const [selected, ...rest] = candidates;
  if (selected) {
    if (rest.length > 0) return null;
    return { candidateId: selected.id, contentHash: contentHashForLocation(db, selected.filePath) };
  }
  const hash = contentHashForLocation(db, currentPath);
  return hash ? { candidateId: null, contentHash: hash } : null;
}

// ── D-009 预检载体计划 ───────────────────────────────────────────────────────────

/** 载体计划结果：`ok: false` 是调用方入参自相矛盾（直接当失败返回）；带 finding 的仍是成功返回。 */
type CarrierOutcome =
  | {
      ok: true;
      plan: ContinuityCarrierPlan | null;
      profile: CapabilityProfile | null;
      findings: ContinuityGenerationFinding[];
    }
  | { ok: false; failure: DomainResult<never> };

/** 没有能力事实时的固定结果：不证明也不否认，由分集审计与 gate 决定后续。 */
const NO_CARRIER: CarrierOutcome = { ok: true, plan: null, profile: null, findings: [] };

/**
 * 跑 D-009 预检载体计划：两种能力入参只能给一个，都不给就没有可证明的载体（`NO_CARRIER`）。
 *
 * profile 要先解析/校验（`resolveCapabilityProfile` 判 available、再 `validateCapabilityProfile`），任何一步
 * 不过都按 `reference_capacity_insufficient` 硬阻断——部署没准入时唯一的出路是配置账号，不是点确认。
 * 然后用身份计划（资产族）或解析出的闭包（分镜/轨道）搭 manifest，交给 `planContinuityCarriers`：planner
 * 判 `invalid_input` 说明请求本身自相矛盾，按调用方错误返回；其余失败映射为
 * `reference_capacity_insufficient` 或 `reference_unavailable` 的硬阻断。
 */
function planCarrier(
  db: MuvkaDb,
  projectId: string,
  target: TargetFacts,
  input: ContinuityGenerationAdmissionInput,
  identityPlan: AssetGenerationPlan | null,
): CarrierOutcome {
  const resolveInput = input.capabilityProfileInput ?? null;
  const admittedProfile = input.capabilityProfile ?? null;
  if (resolveInput && admittedProfile) {
    return {
      ok: false,
      failure: domainFailure(
        "invalid_input",
        "supply either capabilityProfileInput or capabilityProfile, not both",
      ),
    };
  }
  if (!resolveInput && !admittedProfile) return NO_CARRIER;

  let profile: CapabilityProfile;
  if (resolveInput) {
    const resolved = resolveCapabilityProfile(resolveInput);
    if (resolved.status !== "available" || resolved.profile === null) {
      // 没准入的部署没有可用的引用容量：请求载不动，用户能做的只有去配置账号。
      return {
        ok: true,
        plan: null,
        profile: null,
        findings: [
          finding({
            code: "reference_capacity_insufficient",
            source: "carrier_plan",
            status: "blocked",
            determinism: "deterministic",
            confirmable: false,
            message: "the production capability profile is not admitted for this deployment",
            details: {
              admissionStage: "capability_profile",
              service: resolveInput.service,
              modelName: resolveInput.modelName,
              profileGaps: resolved.gaps.map((gap) => gap.code),
              profileGapDetails: resolved.gaps.slice(0, 10).map((gap) => gap.detail),
            },
          }),
        ],
      };
    }
    profile = resolved.profile;
  } else if (admittedProfile) {
    profile = admittedProfile;
  } else {
    return NO_CARRIER;
  }

  // 契约自身拒收的声明（例如收窄 `implementedModes` 后 `exclusiveModePairs` 还引用已删模式）
  // 没有可规划的依据，同样按容量不足阻断。
  const admitted = validateCapabilityProfile(profile);
  if (!admitted.ok) {
    return {
      ok: true,
      plan: null,
      profile: null,
      findings: [
        finding({
          code: "reference_capacity_insufficient",
          source: "carrier_plan",
          status: "blocked",
          determinism: "deterministic",
          confirmable: false,
          message: admitted.message,
          details: {
            admissionStage: "capability_profile",
            profileId: profile.profileId,
            profileInvalid: true,
            declaredModes: [...profile.modes],
            profileIssues: readValidationIssues(admitted.details).slice(0, 10),
          },
        }),
      ],
    };
  }
  profile = admitted.value;

  const manifest = carrierManifest(db, projectId, target, identityPlan);
  if (!manifest) return NO_CARRIER;
  const keyframe = input.keyframe ?? null;
  const planned = planContinuityCarriers({
    manifest,
    profile,
    ...(keyframe ? { keyframe } : {}),
  });
  if (planned.ok) {
    return {
      ok: true,
      plan: planned.value,
      profile,
      findings: [],
    };
  }
  if (planned.code === "invalid_input") {
    // 结构上就不成立的请求（素材重复、没有任何已声明模式能表达、关键帧与 manifest 冲突）是调用方
    // 自相矛盾，不属于连续性策略的判定。
    return {
      ok: false,
      failure: domainFailure("invalid_input", planned.message, {
        details: { plannerCode: planned.code, ...planned.details },
      }),
    };
  }
  const code: ContinuityGenerationDecisionCode =
    planned.code === "reference_capacity_insufficient"
      ? "reference_capacity_insufficient"
      : "reference_unavailable";
  return {
    ok: true,
    plan: null,
    profile,
    findings: [
      finding({
        code,
        source: "carrier_plan",
        status: "blocked",
        determinism: "deterministic",
        confirmable: false,
        message: planned.message,
        details: {
          plannerCode: planned.code,
          profileId: profile.profileId,
          profileVersion: profile.profileVersion,
          ...planned.details,
        },
      }),
    ],
  };
}

/**
 * 把一次请求的逻辑闭包表示成 `MaterialManifest`。
 *
 * 资产族目标用 D-010 刚放行的身份计划；分镜与轨道目标走共享的连续性解析器，这样「计划中的载体」与
 * 「审计里冻结的载体」说的是同一批 materialId。`manifestId` 是本地拼的稳定串，providers 侧按它规划载体。
 */
function carrierManifest(
  db: MuvkaDb,
  projectId: string,
  target: TargetFacts,
  identityPlan: AssetGenerationPlan | null,
): MaterialManifest | null {
  if (target.candidateTargetKind !== null) return identityPlan?.manifest ?? null;
  const resolution =
    target.kind === "storyboard"
      ? resolveStoryboardContinuityReferences(db, { projectId, storyboardId: target.id })
      : resolveVideoTrackContinuityReferences(db, { projectId, videoTrackId: target.id });
  return {
    manifestId: `continuity-generation-${target.kind}-${target.id}`,
    materials: materialRefsForFacts(resolution.references),
  };
}

/** 与编译器、审计同一套 materialId 投影（`continuityStaleness.continuityMaterialId`），三处必须一致。 */
function materialRefsForFacts(facts: readonly ContinuityReferenceFact[]): MaterialRef[] {
  return facts.map((fact, order) => {
    const material: MaterialRef = {
      materialId: continuityMaterialId({
        sourceKind: fact.sourceKind,
        sourceId: fact.sourceId,
        revision: fact.revision,
        contentHash: fact.contentHash,
        semanticRole: fact.semanticRole,
      }),
      ...(fact.sourceKind === "asset" || fact.sourceKind === "derived_asset"
        ? { assetId: fact.sourceId }
        : fact.assetId
          ? { assetId: fact.assetId }
          : {}),
      ...(fact.revision > 0 ? { revision: fact.revision } : {}),
      ...(fact.contentHash ? { contentHash: fact.contentHash } : {}),
      modality: fact.modality,
      semanticRole: fact.semanticRole,
      subjectIds: [...fact.subjectIds],
      required: fact.required,
      order,
    };
    return material;
  });
}

// ── D-014 冻结视觉 gate ────────────────────────────────────────────────────────

/** gate 结果：证据事实（可能为 null）加上它产生的 findings。 */
interface GateOutcome {
  gate: ContinuityGenerationGateFact | null;
  findings: ContinuityGenerationFinding[];
}

/**
 * 取目标当前产物（本目标已经带着的输出）的冻结视觉证据（D-014）。
 *
 * 视频轨看 `videoTracks.selectedCandidateId` 指向的候选；资产族与分镜看最新一条选中的图片候选。
 * 没有产物时返回空，不算问题；但资产族目标有当前图却一条候选行都没有时给一条 `unverifiable_legacy`
 * 可确认项——legacy 数据绝不能显示成通过（D-016）。查询都带 `projectId`。
 */
function resolveTargetGate(db: MuvkaDb, projectId: string, target: TargetFacts): GateOutcome {
  if (target.kind === "video_track") {
    const track = db
      .select({ selectedCandidateId: videoTracks.selectedCandidateId })
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, target.id)))
      .get();
    const candidateId = trimOrNull(track?.selectedCandidateId);
    if (!candidateId) return { gate: null, findings: [] };
    const candidate = db
      .select()
      .from(videoCandidates)
      .where(and(eq(videoCandidates.projectId, projectId), eq(videoCandidates.id, candidateId)))
      .get();
    if (!candidate) return { gate: null, findings: [] };
    const evidence = resolveMediaCandidateGateEvidence(db, {
      projectId,
      candidateKind: "video_candidate",
      candidateId: candidate.id,
      filePath: candidate.filePath,
      generationSnapshotRef: candidate.generationSnapshotRef,
      inputFingerprint: candidate.inputFingerprint,
      legacyErrorReason: candidate.errorReason,
    });
    return gateOutcome("video_candidate", candidate.id, evidence);
  }

  if (target.candidateTargetKind !== null) {
    const candidates = selectedImageCandidates(
      db,
      projectId,
      target.candidateTargetKind,
      target.id,
    );
    const newest = candidates[0];
    if (!newest) {
      if (!target.currentPath) return { gate: null, findings: [] };
      // 有当前图却没有任何候选行时完全没有质量证据：legacy 数据绝不显示为通过（D-016）。
      return {
        gate: null,
        findings: [
          finding({
            code: "unverifiable_legacy",
            source: "visual_gate",
            status: "unverifiable",
            determinism: "unverifiable",
            confirmable: true,
            message: "the current image has no candidate row, so its visual gate cannot be proven",
            details: {
              gateStatus: "legacy_unverifiable",
              candidateKind: "media_candidate",
              candidateId: null,
            },
          }),
        ],
      };
    }
    const evidence = resolveMediaCandidateGateEvidence(db, {
      projectId,
      candidateKind: "media_candidate",
      candidateId: newest.id,
      filePath: newest.filePath,
      generationSnapshotRef: newest.generationSnapshotRef,
      inputFingerprint: newest.inputFingerprint,
      legacyErrorReason: newest.errorReason,
    });
    return gateOutcome("media_candidate", newest.id, evidence);
  }

  const candidates = selectedImageCandidates(db, projectId, "storyboard", target.id);
  const newest = candidates[0];
  if (!newest) return { gate: null, findings: [] };
  const evidence = resolveMediaCandidateGateEvidence(db, {
    projectId,
    candidateKind: "media_candidate",
    candidateId: newest.id,
    filePath: newest.filePath,
    generationSnapshotRef: newest.generationSnapshotRef,
    inputFingerprint: newest.inputFingerprint,
    legacyErrorReason: newest.errorReason,
  });
  return gateOutcome("media_candidate", newest.id, evidence);
}

/**
 * 把 gate 证据映射成判定（D-014）：`pass`/`manual` 不产生 finding；`fail` 是确定性阻断
 * （`candidate_visual_mismatch`，失败语义表里「否」）；`warn`/`unavailable`/`legacy_unverifiable` 需要严格
 * 确认，其中 `unavailable` 绝不算通过。`gate` 事实无论哪种状态都回传，供 UI 显示证据来源。
 */
function gateOutcome(
  candidateKind: "media_candidate" | "video_candidate",
  candidateId: string,
  evidence: MediaCandidateGateEvidence,
): GateOutcome {
  const gate: ContinuityGenerationGateFact = {
    candidateKind,
    candidateId,
    status: evidence.status,
    stale: evidence.stale,
    runId: evidence.runId,
  };
  if (evidence.status === "pass" || evidence.status === "manual") return { gate, findings: [] };
  const details: Record<string, unknown> = {
    gateStatus: evidence.status,
    gateStale: evidence.stale,
    candidateKind,
    candidateId,
    runId: evidence.runId,
    policyVersion: evidence.policyVersion,
    evidenceVersion: evidence.evidenceVersion,
  };
  if (evidence.status === "fail") {
    return {
      gate,
      findings: [
        finding({
          code: "candidate_visual_mismatch",
          source: "visual_gate",
          status: "blocked",
          determinism: "deterministic",
          confirmable: false,
          message: "the current output failed the visual quality gate and must not become the base",
          details,
        }),
      ],
    };
  }
  if (evidence.status === "legacy_unverifiable") {
    return {
      gate,
      findings: [
        finding({
          code: "unverifiable_legacy",
          source: "visual_gate",
          status: "unverifiable",
          determinism: "unverifiable",
          confirmable: true,
          message: "the current output carries no frozen snapshot, so its gate cannot be proven",
          details,
        }),
      ],
    };
  }
  return {
    gate,
    findings: [
      finding({
        code: "visual_gate_confirmation_required",
        source: "visual_gate",
        status: evidence.status === "warn" ? "warning" : "unavailable",
        determinism: "unverifiable",
        confirmable: true,
        message: `the visual quality gate of the current output is ${evidence.status}`,
        details,
      }),
    ],
  };
}

// ── 判定组合 ───────────────────────────────────────────────────────────────────

/**
 * 选对外判定码：`ready` → `null`；`unavailable` → 一律 `unverifiable_legacy`；否则先在本层 findings 里按
 * `DECISION_CODE_PRIORITY` 取（判 `blocked` 时只看 `status === "blocked"` 的 finding），本层没人认领就用分集
 * 审计的主导项投影，仍然没有才落 `unverifiable_legacy`。
 */
function pickDecisionCode(input: {
  decision: ContinuityAdmissionDecision;
  findings: readonly ContinuityGenerationFinding[];
  audit: ContinuityAuditResult | null;
}): ContinuityGenerationDecisionCode | null {
  if (input.decision === "ready") return null;
  if (input.decision === "unavailable") return "unverifiable_legacy";
  // 本层证出的 finding 优先拥有判定码；同组内按上面的优先级顺序做稳定 tie-break。
  const relevant = input.findings.filter(
    (item) => input.decision !== "blocked" || item.status === "blocked",
  );
  for (const code of DECISION_CODE_PRIORITY) {
    if (relevant.some((item) => item.code === code)) return code;
  }
  // 预检没有 finding 认领判定时由分集审计接手：报出的码就是 UI 看到的主导审计项投影后的结果。
  const items = (input.audit?.items ?? []).filter(
    (item) => input.decision !== "blocked" || item.status === "blocked",
  );
  const dominant = dominantItem(items);
  return dominant ? projectAuditCode(dominant.code) : "unverifiable_legacy";
}

/**
 * 选 `details.stage`：`ready` → `none`；`unavailable` → 没有分集时 `episode_unresolved`，有分集时
 * `episode_read_model`；其余先看哪个 finding 认领了这个 code（finding 的 `source` 即阶段），再回落
 * `episode_audit`；分集读模型本身失败时用 `episode_read_model`。
 */
function pickStage(input: {
  decision: ContinuityAdmissionDecision;
  code: ContinuityGenerationDecisionCode | null;
  findings: readonly ContinuityGenerationFinding[];
  episodeId: string | null;
  episodeFailure: boolean;
  episodeDecision: ContinuityAdmissionDecision | null;
}): ContinuityGenerationStage {
  if (input.decision === "ready") return "none";
  if (input.decision === "unavailable") {
    return input.episodeId === null ? "episode_unresolved" : "episode_read_model";
  }
  const owner = input.findings.find((finding) => finding.code === input.code);
  if (owner) return owner.source;
  if (input.episodeDecision === "blocked" || input.episodeDecision === "requires_confirmation") {
    return "episode_audit";
  }
  return input.episodeFailure ? "episode_read_model" : "episode_audit";
}

/** 按审计自带的稳定顺序取最严重的项：blocked > unavailable > unverifiable > warning，同一严重度取先出现的。 */
function dominantItem(items: readonly ContinuityAuditItem[]): ContinuityAuditItem | null {
  const rank: Record<ContinuityAuditItem["status"], number> = {
    blocked: 0,
    unavailable: 1,
    unverifiable: 2,
    warning: 3,
  };
  let best: ContinuityAuditItem | null = null;
  for (const item of items) {
    if (best === null || rank[item.status] < rank[best.status]) best = item;
  }
  return best;
}

/** 审计里「属性无法核验」规则码到人话属性名的映射；清单只给属性与位置，不含路径或密钥。 */
const UNVERIFIABLE_ATTRIBUTE_BY_CODE: Partial<Record<ContinuityAuditCode, string>> = {
  continuity_weather_unverifiable: "weather",
  continuity_time_unverifiable: "time",
  continuity_clothing_unverifiable: "clothing",
  continuity_injury_unverifiable: "injury",
};

/** 收集审计中全部不可验证属性项（按审计顺序，同属性同分镜去重），供 409 响应与确认框列出。 */
function collectUnverifiableAttributes(
  audit: ContinuityAuditResult | null,
): Array<{ attribute: string; code: ContinuityAuditCode; shotId?: string; trackId?: string }> {
  const seen = new Set<string>();
  const out: Array<{
    attribute: string;
    code: ContinuityAuditCode;
    shotId?: string;
    trackId?: string;
  }> = [];
  for (const item of audit?.items ?? []) {
    const attribute = UNVERIFIABLE_ATTRIBUTE_BY_CODE[item.code];
    if (!attribute) continue;
    const key = `${attribute}|${item.shotId ?? ""}|${item.trackId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      attribute,
      code: item.code,
      ...(item.shotId ? { shotId: item.shotId } : {}),
      ...(item.trackId ? { trackId: item.trackId } : {}),
    });
  }
  return out;
}

/** 审计读不出来时返回 `null`；否则取该审计的主导项。 */
function dominantAuditItem(audit: ContinuityAuditResult | null): ContinuityAuditItem | null {
  return audit ? dominantItem(audit.items) : null;
}

/**
 * 把审计更宽的规则码投影到七个共享码（D-017），入口不必自己翻译 `continuity_missing_image`。
 * 未列出的码一律落 `unverifiable_legacy`：新增规则码最坏情况是「要求确认」，不会漏成「通过」。
 */
function projectAuditCode(code: ContinuityAuditCode): ContinuityGenerationDecisionCode {
  switch (code) {
    case "ambiguous_identity":
    case "continuity_conflicting_binding":
      return "ambiguous_identity";
    case "reference_capacity_insufficient":
    case "continuity_missing_image":
    case "continuity_cross_project_reference":
    case "continuity_dangling_reference":
    case "continuity_predecessor_output_missing":
    case "continuity_role_incompatible":
    case "continuity_derived_asset_state_conflict":
      return "reference_unavailable";
    case "continuity_state_conflict":
      return "continuity_state_conflict";
    case "visual_gate_confirmation_required":
      return "visual_gate_confirmation_required";
    case "candidate_visual_mismatch":
      return "candidate_visual_mismatch";
    case "continuity_weather_unverifiable":
    case "continuity_time_unverifiable":
    case "continuity_clothing_unverifiable":
    case "continuity_injury_unverifiable":
      return "unverifiable_attributes";
    case "continuity_stale":
    case "continuity_audit_unavailable":
    case "unverifiable_legacy":
      return "unverifiable_legacy";
    default:
      return "unverifiable_legacy";
  }
}

/** finding 的构造器：只做类型收敛，按 `ContinuityGenerationFinding` 检查字面量，不改值。 */
function finding(input: ContinuityGenerationFinding): ContinuityGenerationFinding {
  return input;
}

/** 读共享校验器失败结果里的 `issues` 列表，不假定它的具体类型。 */
function readValidationIssues(details: unknown): string[] {
  if (!details || typeof details !== "object") return [];
  const issues = (details as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return [];
  return issues.filter((issue): issue is string => typeof issue === "string");
}

/**
 * 载体计划削减（optional reduction）的对外形状，直接再导出 providers 的 `CarrierPlanReduction`。
 * 当前仓库内没有消费方。
 */
export type ContinuityGenerationReduction = CarrierPlanReduction;
