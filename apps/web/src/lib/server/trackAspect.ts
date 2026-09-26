/**
 * 画幅与分辨率的四级解析，以及推广片段的交付完成度判定。
 *
 * 数据通道：请求参数 / `videoTracks` / `projects` / 默认值 → `resolveTrackAspect` → 推广提示词生成
 * （`promptGeneration` 取该轨的画幅）；`videoTracks` + `mediaCandidates` + `deliveryGateRuns` →
 * `clipDeliveryStatus`，后者当前只有测试与交付门禁集成测试在调用，还没有生产消费方。
 * 边界：只读，不写库；不自己跑交付门禁，只读它已写下的最新一条 `deliveryGateRuns` 结果。
 *
 * 画幅（D-019）：取值域是 `VIDEO_RATIO_OPTIONS`（`"9:16" | "16:9" | "1:1" | "3:4" | "4:3"`），
 * 新项目默认竖屏 `9:16`；解析顺序固定为请求 → 轨 → 项目 → 默认，`source` 说明当前值来自哪一层。
 * 分辨率经 `normalizeResolution` 归一到 `"1080p" | "720p" | "480p"`，默认 `720p`。
 * 交付判定只认横竖两种画幅（`PromoDeliveryAspect`），与 `promoClipPipeline` 的 `PROMO_DELIVERY_ASPECTS` 同集合。
 */
import type { MarkArtLandDb } from "@markartland/db";
import { deliveryGateRuns, mediaCandidates, projects, videoTracks } from "@markartland/db";
import {
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  normalizeResolution,
} from "@markartland/shared/projectOptions";
import { and, desc, eq } from "drizzle-orm";

/** 画幅/分辨率实际来自哪一层；与解析顺序一一对应，界面用它显示「当前值的来源」。 */
export type TrackAspectSource = "request" | "track" | "project" | "default";

/** 调用方（路由或任务）传入的覆盖值；空串和纯空白按未提供处理。 */
export interface TrackAspectRequest {
  aspect?: string | null;
  resolution?: string | null;
}

/** 解析结果；`aspect` 是选定层的原值不做归一，`resolution` 已归一到清晰度档位。 */
export interface ResolvedTrackAspect {
  aspect: string;
  resolution: string;
  source: TrackAspectSource;
}

/** 推广片段交付要覆盖的横竖两种画幅。 */
export type PromoDeliveryAspect = "16:9" | "9:16";
/**
 * 交付未完成的原因：
 * `missing_video` 该画幅没有选中的轨；`missing_composite` 轨有选中候选但没有选中的成片；
 * `gate_failed` 门禁判失败；`manual` 门禁只拿到人工批准、当前不算自动通过；
 * `stale` 门禁策略或证据源已变；`unchecked` 还没跑完或证据不足；
 * `legacy_unchecked` 只有旧格式的 JSON 结果，必须重跑门禁才能算通过。
 */
export type PromoDeliveryBlocker =
  | "missing_video"
  | "missing_composite"
  | "gate_failed"
  | "manual"
  | "stale"
  | "legacy_unchecked"
  | "unchecked";

/** 一个分集的交付完成度：还缺哪些画幅，每个缺失画幅的阻挡原因。 */
export interface ClipDeliveryStatus {
  complete: boolean;
  missingAspects: PromoDeliveryAspect[];
  blockers: Partial<Record<PromoDeliveryAspect, PromoDeliveryBlocker>>;
}

/**
 * 判断分集在给定画幅上是否都交付完成。
 *
 * 每个画幅要依次满足：有一条选中了候选、且解析出的画幅等于该画幅的轨 → 该轨有一条 `selected` 的
 * `video_composite` 候选 → 该候选最新一条交付门禁结果为 `pass`。任一步缺失或未通过都记入
 * `missingAspects` 并在 `blockers` 里给出原因。
 *
 * 轨迹象与旧的 JSON 门禁结果只算「未检查」，不会被当成交付完成——重跑门禁前不提升交付状态。
 */
export function clipDeliveryStatus(
  db: MarkArtLandDb,
  input: {
    projectId: string;
    scriptEpisodeId: string;
    aspects: readonly PromoDeliveryAspect[];
  },
): ClipDeliveryStatus {
  const tracks = db
    .select()
    .from(videoTracks)
    .where(
      and(
        eq(videoTracks.projectId, input.projectId),
        eq(videoTracks.scriptEpisodeId, input.scriptEpisodeId),
      ),
    )
    .all();
  const missingAspects: PromoDeliveryAspect[] = [];
  const blockers: Partial<Record<PromoDeliveryAspect, PromoDeliveryBlocker>> = {};

  for (const aspect of input.aspects) {
    // 轨的画幅按解析链算（请求层不参与），所以这里对每条候选轨各查一次；分集轨数是个位数，没做批量。
    const track = tracks.find(
      (candidate) =>
        candidate.selectedCandidateId &&
        resolveTrackAspect(db, input.projectId, candidate.id).aspect === aspect,
    );
    if (!track) {
      missingAspects.push(aspect);
      blockers[aspect] = "missing_video";
      continue;
    }

    const composite = db
      .select()
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, input.projectId),
          eq(mediaCandidates.targetKind, "video_track"),
          eq(mediaCandidates.targetId, track.id),
          eq(mediaCandidates.mediaKind, "video_composite"),
          eq(mediaCandidates.selected, true),
        ),
      )
      .orderBy(
        desc(mediaCandidates.selectedAt),
        desc(mediaCandidates.createdAt),
        desc(mediaCandidates.id),
      )
      .get();
    if (!composite) {
      missingAspects.push(aspect);
      blockers[aspect] = "missing_composite";
      continue;
    }

    const gate = db
      .select({ status: deliveryGateRuns.status })
      .from(deliveryGateRuns)
      .where(
        and(
          eq(deliveryGateRuns.projectId, input.projectId),
          eq(deliveryGateRuns.candidateKind, "media_candidate"),
          eq(deliveryGateRuns.candidateId, composite.id),
        ),
      )
      // 同一候选可能有多次检查记录，按创建时间和 id 倒序取最新一条，id 兜底保证顺序稳定。
      .orderBy(desc(deliveryGateRuns.createdAt), desc(deliveryGateRuns.id))
      .get();
    const blocker = deliveryGateBlocker(gate?.status, composite.errorReason);
    if (blocker) {
      missingAspects.push(aspect);
      blockers[aspect] = blocker;
    }
  }

  return { complete: missingAspects.length === 0, missingAspects, blockers };
}

/**
 * 把最新一条门禁状态映射成阻挡原因；`pass` 返回 null 表示不阻挡。
 *
 * `pending`/`unchecked` 与未知状态都算未检查；完全没有门禁行时再看旧的 JSON 结果，
 * 有旧结果记 `legacy_unchecked`（提示需重跑），没有就记 `unchecked`。
 */
function deliveryGateBlocker(
  status: string | null | undefined,
  legacyErrorReason: string | null,
): PromoDeliveryBlocker | null {
  switch (status) {
    case "pass":
      return null;
    case "fail":
      return "gate_failed";
    case "manual":
      return "manual";
    case "stale":
      return "stale";
    case "pending":
    case "unchecked":
      return "unchecked";
    case undefined:
    case null:
      return hasLegacyGateEvidence(legacyErrorReason) ? "legacy_unchecked" : "unchecked";
    default:
      return "unchecked";
  }
}

/**
 * 候选的 `errorReason` 里是否留着旧格式的门禁结果。
 *
 * 旧数据把门禁结论塞进 `errorReason` 的 JSON（形如 `{"gate":"pass"}`），这里只判断字段形状与
 * `gate` 的取值，不回读结论——即便旧结果是 `pass` 也只算「有旧证据」，必须重跑门禁才算通过。
 */
function hasLegacyGateEvidence(errorReason: string | null): boolean {
  if (!errorReason) return false;
  try {
    const parsed: unknown = JSON.parse(errorReason);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "gate" in parsed &&
      (["pass", "manual", "fail"] as const).includes(
        (parsed as { gate?: unknown }).gate as "pass" | "manual" | "fail",
      )
    );
  } catch {
    return false;
  }
}

/** `trim` 后为空视同未提供，避免空白值把下一级配置挡住。 */
const nonEmpty = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

/**
 * 按请求 → 轨 → 项目 → 默认的固定顺序解析画幅与分辨率。
 *
 * 画幅取第一个非空值，不做归一也不校验，调用方给什么就用什么；分辨率逐层补齐：请求层和轨层
 * 用本层的分辨率、缺了回退项目档位，项目层用项目档位，走到默认层时画幅取 `DEFAULT_VIDEO_RATIO`，
 * 但分辨率仍优先用请求里的值，没有才用 `DEFAULT_RESOLUTION`。轨或项目行不存在不报错，继续往下回退。
 */
export function resolveTrackAspect(
  db: MarkArtLandDb,
  projectId: string,
  trackId: string,
  requested?: TrackAspectRequest | null,
): ResolvedTrackAspect {
  const requestAspect = nonEmpty(requested?.aspect);
  const requestResolution = nonEmpty(requested?.resolution);
  const track = db
    .select({ aspect: videoTracks.aspectRatio, resolution: videoTracks.resolution })
    .from(videoTracks)
    .where(and(eq(videoTracks.id, trackId), eq(videoTracks.projectId, projectId)))
    .get();
  const project = db
    .select({ aspect: projects.videoRatio, resolution: projects.imageQuality })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();

  const projectAspect = nonEmpty(project?.aspect);
  const projectResolution = normalizeResolution(project?.resolution ?? DEFAULT_RESOLUTION);

  if (requestAspect) {
    return {
      aspect: requestAspect,
      resolution: normalizeResolution(requestResolution ?? projectResolution),
      source: "request",
    };
  }

  const trackAspect = nonEmpty(track?.aspect);
  if (trackAspect) {
    return {
      aspect: trackAspect,
      resolution: normalizeResolution(track?.resolution ?? projectResolution),
      source: "track",
    };
  }

  if (projectAspect) {
    return { aspect: projectAspect, resolution: projectResolution, source: "project" };
  }

  return {
    aspect: DEFAULT_VIDEO_RATIO,
    resolution: normalizeResolution(requestResolution ?? DEFAULT_RESOLUTION),
    source: "default",
  };
}
