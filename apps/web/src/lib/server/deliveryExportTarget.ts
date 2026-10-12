/**
 * 导出目标解析（D-513）：一个候选能不能作为「成片」导出，导出文件名里的剧集变量是什么。
 *
 * 数据通道：`media_candidates` 候选 → 本模块 → `runExport`。只认装配产物：集成片（`targetKind = delivery_timeline`）与全片合集
 * （`delivery_compilation`），`video_composite`、成功、有文件；轨成片、宣发合成、草稿装配、读时已过期的成片都拒绝；
 * 出厂门禁必须是当前 `pass`（`assertProjectDeliveryGate(target: "export")`，不允许人工放行）。
 * 剧集变量口径：集成片 序号 = 集号、风格 = `episode`、时长 = 时间线条目 `outMs - inMs` 之和；
 * 合集 序号 = 0、风格 = `series`、时长 = 各集时间线时长之和 + 集间黑场；画幅与语言取自时间线 / 合集。
 * 边界：只读，不写库；失败抛 {@link ExportTargetError}（`code` 稳定，调用方原样映射）。
 */
import {
  type MarkArtLandDb,
  deliveryTimelineItems,
  type mediaCandidates,
  scriptEpisodes,
} from "@markartland/db";
import { and, asc, eq } from "drizzle-orm";
import type { OperationContext } from "./dataObjects/contracts";
import { getDeliveryCompilation } from "./deliveryCompilation";
import { DeliveryGateAssertionError, assertProjectDeliveryGate } from "./deliveryGateAssertion";
import { DELIVERY_ASPECT_RATIOS, deliveryProfileForAspect } from "./deliveryProfiles";
import { getDeliveryTimeline } from "./deliveryTimeline";
import { SERIES_GAP_SEC } from "./ffmpeg";
import { mediaCandidateBodyHash } from "./mediaCandidates";

export class ExportTargetError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ExportTargetError";
  }
}

export interface ResolvedExportTarget {
  kind: "episode" | "series";
  sequence: number;
  narrativeStyle: "episode" | "series";
  durationSec: number;
  aspect: "9:16" | "16:9";
  locale: "zh" | "en";
  /** 成片的 data ref（外挂 srt / 署名与它同名同目录）。 */
  filePath: string;
}

function localeOf(raw: string): "zh" | "en" {
  return raw.toLowerCase().startsWith("zh") ? "zh" : "en";
}

function aspectOf(raw: string): "9:16" | "16:9" {
  if (!(DELIVERY_ASPECT_RATIOS as readonly string[]).includes(raw)) {
    throw new ExportTargetError("export_candidate_not_exportable");
  }
  return raw as "9:16" | "16:9";
}

function timelineDurationSec(db: MarkArtLandDb, projectId: string, timelineId: string): number {
  const items = db
    .select({ inMs: deliveryTimelineItems.inMs, outMs: deliveryTimelineItems.outMs })
    .from(deliveryTimelineItems)
    .where(
      and(
        eq(deliveryTimelineItems.projectId, projectId),
        eq(deliveryTimelineItems.timelineId, timelineId),
      ),
    )
    .orderBy(asc(deliveryTimelineItems.order))
    .all();
  return items.reduce((sum, item) => sum + (item.outMs - item.inMs), 0) / 1000;
}

/** 校验并解析导出目标；任何一步不满足都抛 {@link ExportTargetError}。 */
export function resolveExportTarget(
  db: MarkArtLandDb,
  context: OperationContext,
  candidate: typeof mediaCandidates.$inferSelect,
): ResolvedExportTarget {
  const projectId = candidate.projectId;
  if (
    (candidate.targetKind !== "delivery_timeline" &&
      candidate.targetKind !== "delivery_compilation") ||
    candidate.mediaKind !== "video_composite" ||
    candidate.state !== "succeeded" ||
    !candidate.filePath
  ) {
    throw new ExportTargetError("export_candidate_not_exportable");
  }

  let target: ResolvedExportTarget;
  let sourceFingerprint: string;
  let workflowTargetObjectIds: string[];
  if (candidate.targetKind === "delivery_timeline") {
    const snapshot = getDeliveryTimeline(db, context, candidate.targetId);
    if (!snapshot.ok) throw new ExportTargetError("export_candidate_stale");
    const timeline = snapshot.value.timeline;
    if (timeline.timelineKey.includes(":draft:"))
      throw new ExportTargetError("export_candidate_draft");
    if (
      snapshot.value.stale ||
      snapshot.value.effectiveStatus !== "succeeded" ||
      timeline.outputCandidateId !== candidate.id
    ) {
      throw new ExportTargetError("export_candidate_stale");
    }
    const episodeId = snapshot.value.items[0]?.scriptEpisodeId;
    const episode = episodeId
      ? db
          .select({ episode: scriptEpisodes.episode })
          .from(scriptEpisodes)
          .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
          .get()
      : undefined;
    target = {
      kind: "episode",
      sequence: episode?.episode ?? 0,
      narrativeStyle: "episode",
      durationSec: timelineDurationSec(db, projectId, timeline.id),
      aspect: aspectOf(timeline.aspectRatio),
      locale: localeOf(timeline.locale),
      filePath: candidate.filePath,
    };
    sourceFingerprint = timeline.sourceFingerprint;
    workflowTargetObjectIds = snapshot.value.items.map((item) => item.videoTrackId);
  } else {
    const snapshot = getDeliveryCompilation(db, context, candidate.targetId);
    if (!snapshot.ok) throw new ExportTargetError("export_candidate_stale");
    const compilation = snapshot.value.compilation;
    if (
      snapshot.value.stale ||
      snapshot.value.effectiveStatus !== "succeeded" ||
      compilation.outputCandidateId !== candidate.id
    ) {
      throw new ExportTargetError("export_candidate_stale");
    }
    const members = snapshot.value.members;
    const memberSeconds = members.reduce(
      (sum, member) => sum + timelineDurationSec(db, projectId, member.timelineId),
      0,
    );
    target = {
      kind: "series",
      sequence: 0,
      narrativeStyle: "series",
      durationSec: memberSeconds + Math.max(0, members.length - 1) * SERIES_GAP_SEC,
      aspect: aspectOf(compilation.aspectRatio),
      locale: localeOf(compilation.locale),
      filePath: candidate.filePath,
    };
    sourceFingerprint = compilation.sourceFingerprint;
    workflowTargetObjectIds = members.map((member) => member.scriptEpisodeId);
  }

  // 出厂门禁：策略版本取该画幅 HD 档规格版本，指纹 = 装配源指纹 + 当前成片字节哈希（字节被换过就对不上）。
  const profile = deliveryProfileForAspect(target.aspect);
  try {
    assertProjectDeliveryGate(db, context, {
      target: "export",
      candidateKind: "media_candidate",
      candidateId: candidate.id,
      policyVersion: profile?.spec.version ?? "",
      sourceFingerprint: `${sourceFingerprint}:${mediaCandidateBodyHash({ filePath: candidate.filePath }) ?? "unhashed"}`,
      workflowTargetObjectIds,
    });
  } catch (error) {
    if (error instanceof DeliveryGateAssertionError) {
      throw new ExportTargetError("export_delivery_gate_failed");
    }
    throw error;
  }
  return target;
}
