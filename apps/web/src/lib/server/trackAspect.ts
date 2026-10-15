/**
 * 画幅与分辨率的四级解析。
 *
 * 数据通道：请求参数 / `videoTracks` / `projects` / 默认值 → `resolveTrackAspect` → 推广提示词生成
 * （`promptGeneration` 取该轨的画幅）与成片装配预检（`deliveryAssemblyReadiness`）。
 * 边界：只读，不写库。交付完成度由装配预检读模型回答，这里不判。
 *
 * 画幅（D-019）：取值域是 `VIDEO_RATIO_OPTIONS`（`"9:16" | "16:9" | "1:1" | "3:4" | "4:3"`），
 * 新项目默认竖屏 `9:16`；解析顺序固定为请求 → 轨 → 项目 → 默认，`source` 说明当前值来自哪一层。
 * 分辨率经 `normalizeResolution` 归一到 `"1080p" | "720p" | "480p"`，默认 `720p`。
 */
import type { DbTransaction, MarkArtLandDb } from "@markartland/db";
import { projects, videoTracks } from "@markartland/db";
import {
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  normalizeResolution,
} from "@markartland/shared/projectOptions";
import { and, eq } from "drizzle-orm";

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
  db: MarkArtLandDb | DbTransaction,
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
