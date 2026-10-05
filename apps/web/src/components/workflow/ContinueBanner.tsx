"use client";

/**
 * 「继续上次」横幅：显示上次停下的对象，并提供回到它的按钮。
 *
 * 数据来源：`useWorkflowAnchor`（query key `["workflowSession", projectId]`）与它的 `clearAnchor`；
 * 本组件不发请求、不缓存数据。
 * 状态集合：读会话中或无锚点时整条不渲染；锚点有效时显示继续按钮；`anchorTargetExists === false`
 * （目标对象已被删）时换成「已移除」文案，按钮改为回项目入口。
 * 响应式：`flex-wrap`，窄屏下操作按钮折到下一行。动画：无。
 * 被 `apps/web/src/components/workflow/WorkflowGuidePanel.test.tsx` 按源码文本扫描：必须保留
 * `anchorTargetExists === false`、`entryStageId`、`clearAnchor` 的调用形态。
 */
import { useI18n } from "@/lib/i18n/provider";
import type { WorkflowAnchor } from "@markartland/shared";
import { ArrowRight, RotateCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useConfirmWorkflowAction } from "./confirmationDescriptor";
import { useWorkflowAnchor } from "./useWorkflowAnchor";

/**
 * 顶部横幅主体。
 *
 * `entryStageId` 是目标已删时的回退阶段，来自场景配置（默认 `novel`）；清锚点要过一次确认弹窗，
 * 确认 key 是 `workflowGuideClearAnchorTitle`/`Message`/`Confirm`。
 */
export function ContinueBanner({
  projectId,
  entryStageId = "novel",
}: { projectId: string; entryStageId?: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const { anchor, anchorTargetExists, anchorDescription, isLoading, clearAnchor } =
    useWorkflowAnchor(projectId);
  const { confirm, dialog } = useConfirmWorkflowAction();
  if (isLoading || !anchor) return null;

  const continueHref = anchorHref(projectId, anchor);
  const removed = anchorTargetExists === false;
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent bg-accent-soft px-4 py-3">
      <div className="flex min-w-0 items-start gap-3">
        <RotateCcw className="mt-0.5 h-4 w-4 shrink-0 text-accent-fg" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-14 font-medium text-fg-heading">
            {removed ? t.workflowContinueRemoved : t.workflowContinueTitle}
          </p>
          {!removed && (
            <p className="truncate text-12 text-fg-muted">
              {anchorDescription ?? `${anchor.objectKind} · ${anchor.objectId}`}
            </p>
          )}
        </div>
      </div>
      <div className="flex items-center gap-2">
        {!removed && (
          <button
            type="button"
            className="btn-ghost btn-xs whitespace-nowrap"
            onClick={() =>
              void (async () => {
                if (
                  await confirm({
                    titleKey: "workflowGuideClearAnchorTitle",
                    messageKey: "workflowGuideClearAnchorMessage",
                    confirmLabelKey: "workflowGuideClearAnchorConfirm",
                    destructive: false,
                  })
                )
                  clearAnchor();
              })()
            }
          >
            {t.workflowGuideBannerDismiss}
          </button>
        )}
        <button
          type="button"
          className="btn btn-secondary btn-sm inline-flex items-center gap-1.5 whitespace-nowrap"
          onClick={() => router.push(removed ? `/p/${projectId}/${entryStageId}` : continueHref)}
        >
          {removed ? t.workflowBackToProject : t.workflowContinueAction}
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      {dialog}
    </div>
  );
}

/**
 * 把锚点拼成阶段路由。
 *
 * 用 query 传 `objectId`/`objectKind`，`episodeId` 与 `subTab` 有值才带，好让目标页按参数还原视图；
 * 项目 ID 编码一次。锚点目标已删时调用方不走到这里。
 */
export function anchorHref(projectId: string, anchor: WorkflowAnchor): string {
  const params = new URLSearchParams({ objectId: anchor.objectId, objectKind: anchor.objectKind });
  if (anchor.episodeId) params.set("episodeId", anchor.episodeId);
  if (anchor.subTab) params.set("subTab", anchor.subTab);
  return `/p/${encodeURIComponent(projectId)}/${anchor.stageId}?${params.toString()}`;
}
