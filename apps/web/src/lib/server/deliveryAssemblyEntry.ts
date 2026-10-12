/**
 * 成片装配入口路由的共用部分：请求体 schema、时间线键、当前时间线查询、阻断摘要与任务入队。
 *
 * 数据通道：装配路由（预检 / 单集 / 全部）→ 本模块 → `deliveryAssemblyReadiness`（阻断唯一事实来源）、
 * `deliveryTimeline`（读当前时间线）、`TaskCenter.createOrReuseActive`。
 * 边界：只读加入队；不写业务行（INV-4），时间线与成片都由 `delivery_assembly` worker 产出。
 * 被 `taskCreationPolicy.test.ts` 按源码文本扫描：任务创建必须过 `assertTaskEntrypoint` 与 `createOrReuseActive`。
 */
import { existsSync } from "node:fs";
import {
  type MarkArtLandDb,
  deliveryTimelines,
  materializeForProvider,
  mediaCandidates,
  normalizeStoredRef,
} from "@markartland/db";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { DomainFailure, OperationContext } from "./dataObjects/contracts";
import type { AssemblyReadiness } from "./deliveryAssemblyReadiness";
import {
  type DeliveryCompilationSnapshot,
  retryDeliveryCompilation,
  startDeliveryCompilation,
} from "./deliveryCompilation";
import { DELIVERY_ASPECT_RATIOS } from "./deliveryProfiles";
import { getDeliveryTimeline } from "./deliveryTimeline";
import { domainFailureResponse } from "./domainFailureResponse";
import { deliverySidecarRefs } from "./mediaPathPolicy";
import { assertTaskEntrypoint } from "./taskCreationPolicy";

/** 装配请求的公共字段；`draft` 缺省为正式装配（U-2：草稿永不进合集与导出）。 */
export const AssemblyRequestFields = {
  aspect: z.enum(DELIVERY_ASPECT_RATIOS),
  locale: z.string().trim().min(1).max(32),
  draft: z.boolean().default(false),
};

/** `timelineKey` 的哈希前缀长度（十六进制字符数），D-507。 */
const KEY_HASH_CHARS = 16;

export function episodeTimelineKey(input: {
  episodeId: string;
  aspect: string;
  locale: string;
  draft: boolean;
  sourceHash: string;
}): string {
  return `ep:${input.episodeId}:${input.aspect}:${input.locale}:${input.draft ? "draft" : "final"}:${input.sourceHash.slice(0, KEY_HASH_CHARS)}`;
}

/** 按键读当前时间线快照（含读时过期判定）；还没有这份时间线返回 null。 */
export function currentTimelineByKey(db: MarkArtLandDb, projectId: string, timelineKey: string) {
  const row = db
    .select({ id: deliveryTimelines.id })
    .from(deliveryTimelines)
    .where(
      and(
        eq(deliveryTimelines.projectId, projectId),
        eq(deliveryTimelines.timelineKey, timelineKey),
      ),
    )
    .get();
  if (!row) return null;
  const snapshot = getDeliveryTimeline(
    db,
    { projectId, actor: "system", source: "api", operationId: "assembly-entry" },
    row.id,
  );
  return snapshot.ok ? snapshot.value : null;
}

/** 已成功且未过期、带输出候选的时间线：同输入重复触发直接复用，不再建任务。 */
export function reusableSuccess(
  snapshot: ReturnType<typeof currentTimelineByKey>,
): { timelineId: string; outputCandidateId: string } | null {
  if (!snapshot || snapshot.stale || snapshot.effectiveStatus !== "succeeded") return null;
  const outputCandidateId = snapshot.timeline.outputCandidateId;
  return outputCandidateId ? { timelineId: snapshot.timeline.id, outputCandidateId } : null;
}

/** 正式装配要求 `ready`；草稿装配允许只有草稿条件（U-2）。硬阻断两种模式都不允许。 */
export function assemblyAllowed(readiness: AssemblyReadiness, draft: boolean): boolean {
  return readiness.ready || (draft && readiness.draftOnly);
}

/** 阻断摘要：逐轨只回原因，不回源候选内部事实。 */
export function blockedSummary(readiness: AssemblyReadiness) {
  return {
    draftOnly: readiness.draftOnly,
    episodeBlockers: readiness.episodeBlockers,
    tracks: readiness.tracks.map((track) => ({
      trackId: track.trackId,
      blockers: track.blockers,
      draftOnly: track.draftOnly,
    })),
  };
}

/** 入队一集装配；payload 带源哈希，输入不变时 `createOrReuseActive` 复用同一任务。业务重试 = 再次调用入口，不自动重试。 */
export function enqueueEpisodeAssembly(
  taskCenter: Pick<TaskCenter, "createOrReuseActive">,
  input: {
    projectId: string;
    episodeId: string;
    episodeLabel: string;
    aspect: string;
    locale: string;
    draft: boolean;
    sourceHash: string;
  },
) {
  assertTaskEntrypoint("delivery_assembly", "page_route");
  return taskCenter.createOrReuseActive({
    projectId: input.projectId,
    type: "delivery_assembly",
    relatedObject: { kind: "script_episode", id: input.episodeId },
    description: `Assemble episode: ${input.episodeLabel}`,
    maxRetries: 0,
    payload: {
      scope: "episode",
      episodeId: input.episodeId,
      aspect: input.aspect,
      locale: input.locale,
      draft: input.draft,
      sourceHash: input.sourceHash,
    },
  });
}

/**
 * 合集命令失败的响应：缺集 `series_blocked` 原样带 `missingEpisodeIds`，过期 `compilation_stale`，其余同 {@link domainFailureResponse}。
 */
export function compilationFailureResponse(failure: DomainFailure) {
  const details = failure.details as { reason?: string; missingEpisodeIds?: string[] } | undefined;
  if (details?.reason === "series_blocked")
    return NextResponse.json(
      { error: "series_blocked", missingEpisodeIds: details.missingEpisodeIds ?? [] },
      { status: 409 },
    );
  if (details?.reason === "compilation_stale")
    return NextResponse.json({ error: "compilation_stale" }, { status: 409 });
  return domainFailureResponse(failure);
}

/**
 * 入队合集装配（series 变体，D-505）：先建 / 复用任务，再把合集交给它（`start` 或 `retry`）。
 *
 * 合集命令失败（缺集、过期、状态不允许）时，刚新建的任务立即取消，不留孤儿任务；复用来的活动任务不动。
 * payload 带合集 id 与源指纹，worker 凭它读合集；关联对象是项目（合集是项目级对象）。
 */
export function submitSeriesAssembly(
  db: MarkArtLandDb,
  taskCenter: Pick<TaskCenter, "createOrReuseActive" | "cancel">,
  context: OperationContext,
  snapshot: DeliveryCompilationSnapshot,
  mode: "start" | "retry",
):
  | { ok: true; result: ReturnType<TaskCenter["createOrReuseActive"]> }
  | { ok: false; failure: DomainFailure } {
  const { compilation } = snapshot;
  assertTaskEntrypoint("delivery_assembly", "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId: compilation.projectId,
    type: "delivery_assembly",
    relatedObject: { kind: "project", id: compilation.projectId },
    description: `Assemble series: ${compilation.compilationKey}`,
    maxRetries: 0,
    payload: {
      scope: "series",
      compilationId: compilation.id,
      aspect: compilation.aspectRatio,
      locale: compilation.locale,
      sourceFingerprint: compilation.sourceFingerprint,
    },
  });
  const command = mode === "start" ? startDeliveryCompilation : retryDeliveryCompilation;
  const moved = command(db, context, compilation.id, result.task.id);
  if (!moved.ok) {
    if (!result.reused) taskCenter.cancel(result.task.id);
    return { ok: false, failure: moved };
  }
  return { ok: true, result };
}

/**
 * 成片产物的可播放引用（交付页经受控 `/media?path=` 读取）：成片、外挂字幕、素材署名。
 * 只回 Data Root 相对 data ref，不回宿主绝对路径；外挂文件实际存在才给，否则 null。
 */
export function deliveryArtifactPaths(
  db: MarkArtLandDb,
  projectId: string,
  outputCandidateId: string | null,
): { outputPath: string | null; srtPath: string | null; creditsPath: string | null } {
  const none = { outputPath: null, srtPath: null, creditsPath: null };
  if (!outputCandidateId) return none;
  const candidate = db
    .select({ file: mediaCandidates.filePath })
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.projectId, projectId), eq(mediaCandidates.id, outputCandidateId)))
    .get();
  if (!candidate?.file) return none;
  let outputPath: string | null;
  try {
    outputPath = normalizeStoredRef(candidate.file);
  } catch {
    return none;
  }
  if (!outputPath) return none;
  const sidecars = deliverySidecarRefs(outputPath);
  const present = (ref: string) => {
    try {
      return existsSync(materializeForProvider(ref)) ? ref : null;
    } catch {
      return null;
    }
  };
  return { outputPath, srtPath: present(sidecars.srt), creditsPath: present(sidecars.credits) };
}
