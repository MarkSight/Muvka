/**
 * 交付质量的两个只读视图：场景质量门禁的合成结果，以及交付页用的项目级快照。
 *
 * 数据流：`creativePlan` 与质量证据 → `buildQualityReadModel`；交付时间线、门禁 run、
 * 变体组三个聚合 owner → `readProjectDeliveryQuality` → `GET /api/projects/[projectId]/tracks`。
 * 边界：只读，不写库、不提升任何状态；时间线、门禁、变体仍归各自的聚合 owner 管。
 * 不变量：质量读模型是同一套 gate 证据的投影，不得产生第二套 pass 口径；
 * 缺证据不得合成出通过。
 * 设计来源：G-03 场景质量组合与工作流投影，见 `docs/backlogs/2026-09-06-unified-creation/G-backlog.md`。
 */

import type { MarkArtLandDb } from "@markartland/db";
import {
  type CreativePlan,
  type QualityCheckKind,
  type QualityEvidence,
  type QualityVerdict,
  type ScenarioProductionModule,
  resolveQualityVerdict,
} from "@markartland/shared";
import type { OperationContext } from "./dataObjects/contracts";
import { listDeliveryGateResults, listDeliveryGateRuns } from "./dataObjects/deliveryGateCommands";
import {
  listDeliveryVariantGroups,
  readVariantComparison,
} from "./dataObjects/variantGroupCommands";
import { DELIVERY_PROFILES } from "./deliveryProfiles";
import { getDeliveryTimeline, listDeliveryTimelines } from "./deliveryTimeline";

// ── 场景质量合成与工作流投影 ──────────────────────────────────────────────────────────

/** 一个质量门的展示形态：判定与它所依据的证据一并返回。 */
export interface QualityGateEntry {
  /** 门 id；共同门用 `common_*`，场景门用 `qualityRequirements` 的 requirementId。 */
  gateId: string;
  kind: string;
  /** 非必需门不参与整体判定，也不因为缺证据判失败。 */
  required: boolean;
  /** 非必需门恒为 true；必需门为 false 时，是证据判失败还是只有不确定证据，由整体状态区分。 */
  passed: boolean;
  evidence: QualityEvidence[];
}

export interface QualityReadModel {
  gates: QualityGateEntry[];
  /** 由必需门聚合：任一 fail → `fail`；只剩不确定 → `uncertain`；否则 `pass`。 */
  overallStatus: "pass" | "fail" | "uncertain";
}

/**
 * 所有场景都适用的共同门：
 * - technical：格式兼容、时长合理、有音轨
 * - identity：角色/商品外观与已批准锚点一致
 *
 * 只有计划里带对应锚点或交付要求时，门才是必需的。
 */
function buildCommonGates(plan: CreativePlan, evidence: QualityEvidence[]): QualityGateEntry[] {
  const byKind = groupByKind(evidence);

  // 技术门对所有交付都必需
  const techEvidence = byKind.get("technical") ?? [];
  const technicalGate: QualityGateEntry = {
    gateId: "common_technical",
    kind: "technical",
    required: true,
    evidence: techEvidence,
    passed: resolveQualityVerdict(techEvidence) === "pass",
  };

  // 身份门只在计划带身份锚点时才必需
  const idEvidence = byKind.get("identity") ?? [];
  const hasIdentityAnchors = plan.anchors.some((a) => a.kind === "identity");
  const identityGate: QualityGateEntry = {
    gateId: "common_identity",
    kind: "identity",
    required: hasIdentityAnchors,
    evidence: idEvidence,
    passed: !hasIdentityAnchors || resolveQualityVerdict(idEvidence) === "pass",
  };

  // 声音门：任一交付要求对白或旁白时才必需
  const audioEvidence = byKind.get("audio") ?? [];
  const needsAudio = plan.deliverables.some((d) => d.audio.dialogue || d.audio.narration);
  const audioGate: QualityGateEntry = {
    gateId: "common_audio",
    kind: "audio",
    required: needsAudio,
    evidence: audioEvidence,
    passed: !needsAudio || resolveQualityVerdict(audioEvidence) === "pass",
  };

  return [technicalGate, identityGate, audioGate];
}

/**
 * 场景模块自己声明的质量门：`qualityRequirements` 每条要求生成一个门，证据按 kind 匹配。
 * 模块解析失败时返回空数组，不猜测要求。
 */
function buildScenarioGates(
  module: ScenarioProductionModule,
  plan: CreativePlan,
  evidence: QualityEvidence[],
): QualityGateEntry[] {
  const result = module.qualityRequirements(plan);
  if (!result.ok) return [];

  const byKind = groupByKind(evidence);

  return result.value.map((req) => {
    const gateEvidence = byKind.get(req.kind as QualityCheckKind) ?? [];
    return {
      gateId: req.requirementId,
      kind: req.kind,
      required: req.required,
      evidence: gateEvidence,
      passed: !req.required || resolveQualityVerdict(gateEvidence) === "pass",
    };
  });
}

/** 按 kind 把证据分桶，供各门按类型取证据。 */
function groupByKind(evidence: QualityEvidence[]): Map<QualityCheckKind, QualityEvidence[]> {
  const map = new Map<QualityCheckKind, QualityEvidence[]>();
  for (const e of evidence) {
    const bucket = map.get(e.kind) ?? [];
    bucket.push(e);
    map.set(e.kind, bucket);
  }
  return map;
}

/**
 * 由必需门算整体状态：
 * - 任一必需门有 fail 证据 → `fail`
 * - 必需门全通过（或没有必需门）→ `pass`
 * - 必需门只剩不确定或缺证据 → `uncertain`
 */
function computeOverallStatus(gates: QualityGateEntry[]): "pass" | "fail" | "uncertain" {
  const requiredGates = gates.filter((g) => g.required);
  if (requiredGates.length === 0) return "pass";

  let hasUncertain = false;

  for (const gate of requiredGates) {
    if (!gate.passed) {
      const hasFail = gate.evidence.some((e) => e.verdict === "fail");
      if (hasFail) return "fail";
      hasUncertain = true;
    }
  }

  return hasUncertain ? "uncertain" : "pass";
}

/**
 * 由计划、质量证据与场景模块合成质量读模型。
 *
 * 共同门在前，场景门接在后面；所有必需门通过整体才是 `pass`。
 * 模块的 `qualityRequirements` 返回错误时只保留共同门，场景门整组跳过，
 * 模块解析错误由调用方在上游处理。
 */
export function buildQualityReadModel(
  plan: CreativePlan,
  evidence: QualityEvidence[],
  module: ScenarioProductionModule,
): QualityReadModel {
  const commonGates = buildCommonGates(plan, evidence);
  const scenarioGates = buildScenarioGates(module, plan, evidence);
  const allGates = [...commonGates, ...scenarioGates];
  return {
    gates: allGates,
    overallStatus: computeOverallStatus(allGates),
  };
}

// ── 交付页的项目级只读投影 ────────────────────────────────────────────────────────────

/**
 * 交付页的只读投影。生命周期、门禁、变体记录仍归各自的聚合查询 owner；本适配器只把它们
 * 拼成一个 HTTP 负载，刻意不做写入，也不提升任何状态。
 */
export function readProjectDeliveryQuality(db: MarkArtLandDb, context: OperationContext) {
  const timelines = listDeliveryTimelines(db, context);
  const gates = listDeliveryGateRuns(db, context);
  const groups = listDeliveryVariantGroups(db, context);
  if (!timelines.ok) return timelines;
  if (!gates.ok) return gates;
  if (!groups.ok) return groups;

  // 单条时间线读失败就跳过，不让一条坏数据挡住整个交付页；此时页面少一条时间线而不是报错。
  const snapshots = timelines.value.flatMap((timeline) => {
    const snapshot = getDeliveryTimeline(db, context, timeline.id);
    return snapshot.ok
      ? [
          {
            ...snapshot.value.timeline,
            effectiveStatus: snapshot.value.effectiveStatus,
            staleReason: snapshot.value.staleReason,
            items: snapshot.value.items.map((item) => ({
              id: item.id,
              order: item.order,
              scriptEpisodeId: item.scriptEpisodeId,
              videoTrackId: item.videoTrackId,
            })),
          },
        ]
      : [];
  });
  const evidence = gates.value.flatMap((run) => {
    const checks = listDeliveryGateResults(db, context, run.id);
    if (!checks.ok) return [];
    return [
      {
        id: run.id,
        candidateId: run.candidateId,
        status: run.status,
        // run 在其生命周期 owner 标记 stale 之前都算当前。这里绝不因为缺证据就合成通过，
        // 也不把遗留 JSON 证据纳入这条归一化读路径。
        applicability: run.status === "stale" ? "stale" : "current",
        manualDecision: manualDecision(run.manualDecision),
        checks: checks.value.map((check) => ({
          id: check.id,
          source: check.checkSource,
          status: check.status,
          detail: check.detail,
        })),
      },
    ];
  });
  // 变体组读失败同样跳过；成对关系以 comparison 为准，不用组行自己拼成员。
  const variants = groups.value.flatMap((group) => {
    const comparison = readVariantComparison(db, context, group.id);
    if (!comparison.ok) return [];
    return [
      {
        ...comparison.value.group,
        members: comparison.value.members.map((member) => ({
          id: member.id,
          candidateId: member.candidateId,
          axisValue: member.axisValue,
          aspectRatio: member.aspectRatio,
          locale: member.locale,
          status: member.status,
          gateStatus: member.gateStatus,
          isBaseline: member.isBaseline,
          isWinner: member.isWinner,
          supersedesMemberId: member.supersedesMemberId,
          tags: member.tags,
          outcome: member.outcome,
        })),
      },
    ];
  });

  return {
    ok: true as const,
    value: {
      timelines: snapshots,
      gates: evidence,
      profiles: Object.values(DELIVERY_PROFILES).map((profile) => ({
        id: profile.id,
        aspectRatio: profile.aspectRatio,
        resolution: profile.resolution,
        safeArea: profile.safeArea,
        // 交付页只展示原生生成档位；重构计划由 `deliveryReframe` 单独计算，不在这里暴露。
        mode: "native_generate" as const,
      })),
      variants,
    },
  };
}

/**
 * 把 run 里的人工决定 JSON 归一化成展示字段：字段缺失或类型不对就留空，
 * `null` 表示没有任何人工决定。
 */
function manualDecision(value: Record<string, unknown> | null): {
  reviewer?: string;
  reason?: string;
  decidedAt?: number;
} | null {
  if (!value) return null;
  return {
    reviewer: stringOrUndefined(value.reviewerId),
    reason: stringOrUndefined(value.reason),
    decidedAt: numberOrUndefined(value.decidedAt),
  };
}

/** 空串与全空白按缺失处理，返回 undefined。 */
function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** 非有限数（`NaN`、`Infinity`）按缺失处理，返回 undefined。 */
function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
