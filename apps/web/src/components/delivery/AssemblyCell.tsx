"use client";

/**
 * 交付矩阵的一格（剧集 × 画幅）的成片装配状态与动作（D-513）。
 *
 * 数据通道：`useEpisodeReadiness`（预检 + 该装配键下的当前时间线）+ 项目任务队列（装配中的进度来源与最近失败原因）
 * + 页面传入的出厂门禁（按输出候选 id 对应）→ 本组件；写操作 `POST delivery/episodes/:id/assemble` 成功后失效预检与任务查询。
 * 状态（`cellPhase`，互斥）：阻断 / 未装配 / 装配中 / 已装配 / 过期 / 失败；每种只给合法动作——
 * 阻断没有装配按钮，只列逐轨原因并链到制作页对应镜头；装配中没有按钮；过期与失败给「重新装配」。
 * 请求带 `expectedSelections`（页面看到的各轨源候选），页面过期时服务端回 `stale_selection`，这里提示并刷新预检。
 * 草稿：草稿装配的成片标「草稿」；草稿永不进合集与导出（说明在顶部栏）。
 * 播放 / 字幕：依赖预检里的 `timeline.outputPath`；服务端没给时只显示状态与出厂检查，不猜路径。
 * 响应式：格子占满所在栅格列，播放器限高；Dark / Light 只用登记的语义 token。
 */
import { CHIP_TONE_CLASSES, type ChipTone } from "@/components/chipTone";
import {
  type CellPhase,
  blockerGroups,
  cellPhase,
  expectedSelections,
  productionTrackHref,
  readinessQueryKey,
  srtPathFor,
  useEpisodeReadiness,
} from "@/lib/client/deliveryAssembly";
import { diagnosticReasonText, knownDiagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import { isActiveTask } from "@/lib/client/taskButtons";
import { useProjectTaskRows } from "@/lib/client/voiceLibrary";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { Layers, Loader2, RotateCcw } from "lucide-react";
import { useState } from "react";
import { MediaPreview, resolveMediaSrc } from "../MediaPreview";

/** 出厂门禁在界面上需要的最小形状（交付页质量数据里的 gate）。 */
export interface AssemblyGateView {
  id: string;
  candidateId: string;
  status: string;
  applicability?: string;
}

const PHASE_TONE: Record<CellPhase, ChipTone> = {
  blocked: "danger",
  unassembled: "neutral",
  processing: "running",
  succeeded: "success",
  stale: "warning",
  failed: "danger",
};

export function AssemblyCell({
  projectId,
  episodeId,
  aspect,
  locale,
  draft,
  gates,
}: {
  projectId: string;
  episodeId: string;
  /** 本格没有单独的剧集名展示（组头已有）；保留 id 用于请求与跳转。 */
  episodeName?: string;
  aspect: "9:16" | "16:9";
  locale: string;
  draft: boolean;
  gates: readonly AssemblyGateView[];
}) {
  const { t, locale: uiLocale } = useI18n();
  const queryClient = useQueryClient();
  const readiness = useEpisodeReadiness({ projectId, episodeId, aspect, locale, draft });
  const tasks = useProjectTaskRows(projectId).filter(
    (task) =>
      task.type === "delivery_assembly" &&
      task.relatedObject?.kind === "script_episode" &&
      task.relatedObject.id === episodeId,
  );
  const action = useServerAction();
  const [reasonsOpen, setReasonsOpen] = useState(false);
  const aspectLabel = aspect === "16:9" ? t.deliveryAspectLandscape : t.deliveryAspectPortrait;

  if (readiness.isLoading) {
    return (
      <div className="delivery-assembly-card p-3 text-13 text-fg-subtle" data-assembly-phase="loading">
        {aspectLabel} · {t.loading}
      </div>
    );
  }
  if (!readiness.data) {
    return (
      <div className="delivery-assembly-card p-3 text-13 text-status-danger-fg" data-assembly-phase="failed">
        {aspectLabel} · {t.operationFailed}
      </div>
    );
  }

  const data = readiness.data;
  const phase = cellPhase(data, draft);
  const groups = blockerGroups(data, draft);
  const timeline = data.timeline;
  const taskActive = tasks.some(isActiveTask);
  const latestFailure = [...tasks]
    .filter((task) => task.state === "failed" || task.state === "succeeded")
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  const failureReason =
    phase === "failed" && latestFailure?.state === "failed"
      ? (latestFailure.failureReason ?? "")
      : null;
  const gate = timeline?.outputCandidateId
    ? gates.find((entry) => entry.candidateId === timeline.outputCandidateId)
    : undefined;
  const srtSrc = timeline?.outputPath
    ? resolveMediaSrc(projectId, srtPathFor(timeline.outputPath))
    : null;

  async function assemble() {
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/delivery/episodes/${episodeId}/assemble`, {
        method: "POST",
        json: { aspect, locale, draft, expectedSelections: expectedSelections(data) },
      }),
    );
    // 无论成功还是页面已过期，都重读预检；成功还要让任务进度出现。
    queryClient.invalidateQueries({
      queryKey: readinessQueryKey(projectId, episodeId, aspect, locale, draft),
    });
    if (done) invalidateTasksQuery(queryClient, projectId);
  }

  const gateStatus = gate?.applicability === "stale" ? "stale" : gate?.status;
  const releasePassed = gateStatus === "pass" || gateStatus === "manual";
  const releaseBlocked = gateStatus === "fail" || gateStatus === "stale";
  const gateLabel = releasePassed
    ? t.assemblyReleasePass
    : releaseBlocked
      ? t.assemblyReleaseFail
      : t.assemblyReleaseUnchecked;
  const gateTone: ChipTone = releasePassed ? "success" : releaseBlocked ? "danger" : "neutral";

  return (
    <div
      className="delivery-assembly-card space-y-2 p-3"
      data-testid={`assembly-cell-${aspect}`}
      data-assembly-phase={phase}
    >
      <div className="delivery-assembly-heading flex flex-wrap items-center justify-between gap-2">
        <span className="text-14 font-medium text-fg">{aspectLabel}</span>
        <span className="flex items-center gap-1.5">
          {draft && <span className="chip bg-chip text-fg-subtle">{t.assemblyDraftChip}</span>}
          <span className={`chip ${CHIP_TONE_CLASSES[PHASE_TONE[phase]]}`}>
            {phase === "processing" && <Loader2 size={12} className="mr-1 inline animate-spin" />}
            {t[`assemblyStatus_${phase}` as const]}
          </span>
        </span>
      </div>

      {phase === "processing" && (
        <p className="text-12 text-fg-muted">
          {t.taskType_delivery_assembly}
          {taskActive ? "" : " …"}
        </p>
      )}

      {phase === "blocked" && (
        <div className="space-y-2">
          {data.draftOnly && !draft && (
            <p className="text-12 text-status-warning-fg">{t.assemblyDraftOnlyHint}</p>
          )}
          <button
            type="button"
            className="btn-ghost btn-xs"
            aria-expanded={reasonsOpen}
            onClick={() => setReasonsOpen((open) => !open)}
          >
            {reasonsOpen ? t.assemblyReasonsHide : t.assemblyReasonsShow}
          </button>
          {reasonsOpen && (
            <ul className="space-y-2" data-testid="assembly-blockers">
              {groups.map((group) => (
                <li key={group.trackId ?? "episode"} className="space-y-1 text-12">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-fg">
                      {group.trackId === null
                        ? t.assemblyEpisodeLevel
                        : interpolateMessage(t.deliveryTrackLabel, { n: group.order + 1 })}
                    </span>
                    {group.trackId !== null && (
                      <a
                        className="btn-ghost btn-xs"
                        href={productionTrackHref(projectId, episodeId, group.trackId)}
                      >
                        {t.assemblyGoToShot}
                      </a>
                    )}
                  </div>
                  <ul className="list-disc space-y-0.5 pl-4 text-status-danger-fg">
                    {group.codes.map((code) => (
                      <li key={code}>{knownDiagnosticCodeText(code, t) ?? t.operationFailed}</li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {phase === "succeeded" && (
        <div className="space-y-2">
          {timeline?.outputPath && (
            <div className="delivery-media-frame">
              <MediaPreview
                projectId={projectId}
                src={timeline.outputPath}
                kind="video"
                ratio={aspect}
                frame="stage"
              />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 text-12">
            <span className="text-fg-muted">{t.assemblyReleaseCheck}</span>
            <span className={`chip ${CHIP_TONE_CLASSES[gateTone]}`}>{gateLabel}</span>
            {gate && (
              <a className="btn-ghost btn-xs" href="#delivery-quality">
                {t.deliveryGateTitle}
              </a>
            )}
            {srtSrc && (
              <a className="btn-ghost btn-xs" href={srtSrc} download>
                {t.assemblyDownloadSrt}
              </a>
            )}
          </div>
        </div>
      )}

      {failureReason !== null && failureReason !== "" && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {diagnosticReasonText(failureReason, t, { locale: uiLocale })}
        </p>
      )}
      {action.failure && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {actionFailureText(action.failure, t)}
        </p>
      )}

      {(phase === "unassembled" || phase === "stale" || phase === "failed") && (
        <button
          type="button"
          className="btn btn-xs delivery-execute"
          disabled={action.busy}
          onClick={assemble}
        >
          {action.busy ? (
            <Loader2 size={15} className="animate-spin" aria-hidden="true" />
          ) : phase === "unassembled" ? (
            <Layers size={15} aria-hidden="true" />
          ) : (
            <RotateCcw size={15} aria-hidden="true" />
          )}
          {phase === "unassembled" ? t.assemblyAction : t.assemblyReassemble}
        </button>
      )}
    </div>
  );
}
