"use client";

/**
 * 中央工作区：Hero 空态与已提交会话的时间线视图，纯 props 驱动（D-012）。
 *
 * owner：中央区域的布局 owner；composer、项目架、锁定 chip、时间线都是 shell 传入的槽位，
 * 本组件不取数，也不持有草稿状态。
 * 视图来源：`resolveWorkspaceView(restorePhase, activeThreadId)`（`creationWorkspaceModel.ts`）
 * 四选一。
 * 状态集合：
 *   - empty：创作标题、提示词输入卡和最近项目。
 *   - timeline：请求时间线在前，composer 在后，按 CSS sticky 底部停靠；
 *     两者均留在文档流，最后一条结果可完整滚出输入区；
 *   - restore-loading / restore-failed：由 `restorePhase` 驱动（D-002 #7），失败态在传了
 *     `onRetryRestore` 时给重试按钮。
 * 响应式档位：布局与断点在 creationHome.css，本组件不判定档位。
 */

import { useI18n } from "@/lib/i18n/provider";
import { Clapperboard, SquarePen } from "lucide-react";
import type { ReactNode } from "react";
import { type CreationRestorePhase, resolveWorkspaceView } from "./creationWorkspaceModel";

/** 中央工作区 props：一个恢复阶段、一个会话 id 与四个槽位。 */
export interface CreationWorkspaceProps {
  /** 之前提交过的会话的恢复阶段（props 驱动）。 */
  restorePhase: CreationRestorePhase;
  /** 当前创作会话；`null` 渲染空态生成器。 */
  activeThreadId: string | null;
  /** 主生成器槽位（owner 是 `GenerationComposer`）。 */
  composer: ReactNode;
  /** 未提交会话的项目架槽位，渲染在 composer 下方 20px（D-003）。 */
  scopeShelf?: ReactNode;
  /** 已提交会话的锁定范围 chip 槽位（在 composer 停靠区上方）。 */
  scopeChip?: ReactNode;
  /**
   * 活动会话的时间线内容（owner 是 `CreationTimeline`）。
   * 原样渲染进可滚动的时间线区域。
   */
  timeline?: ReactNode;
  /** 恢复失败态的重试入口；不传就不显示。 */
  onRetryRestore?: () => void;
}

/**
 * 时间线占位槽（T-E06-F07-037 遗留）：把父级传入的 children 原样渲染，
 * 让工作区接线可以先于真实时间线落地。现在只作为 `timeline` 缺省时的兜底。
 */
export function CreationTimelineSlot({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="creation-timeline-slot" data-timeline-slot="true">
      {children ?? (
        <p className="creation-timeline-slot-placeholder">
          {t.creationWorkspaceTimelinePlaceholder}
        </p>
      )}
    </div>
  );
}

/**
 * 按 `resolveWorkspaceView` 的结果渲染四选一视图：恢复中、恢复失败、时间线、空态。
 * 恢复态优先于空态——绝不能在可能仍存在的会话上闪一下空态（D-002 #7）。
 */
export function CreationWorkspace(props: CreationWorkspaceProps) {
  const { t } = useI18n();
  const view = resolveWorkspaceView(props.restorePhase, props.activeThreadId);

  if (view === "restore-loading") {
    return (
      <div className="creation-workspace" data-workspace-view="restore-loading" aria-live="polite">
        <p className="creation-workspace-restore-state">{t.creationWorkspaceRestoring}</p>
      </div>
    );
  }

  if (view === "restore-failed") {
    return (
      <div className="creation-workspace" data-workspace-view="restore-failed" role="alert">
        <p className="creation-workspace-restore-state">{t.creationWorkspaceRestoreFailed}</p>
        {props.onRetryRestore && (
          <button type="button" className="creation-workspace-retry" onClick={props.onRetryRestore}>
            {t.creationWorkspaceRetryRestore}
          </button>
        )}
      </div>
    );
  }

  if (view === "timeline") {
    return (
      <div className="creation-workspace" data-workspace-view="timeline">
        <div className="creation-workspace-timeline">
          {props.timeline ?? <CreationTimelineSlot />}
        </div>
        <div className="creation-composer-dock">
          {props.scopeChip}
          <div className="creation-composer-dock-card">{props.composer}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="creation-workspace" data-workspace-view="empty">
      <div className="creation-workspace-empty-main">
        <header className="creation-hero">
          <span className="creation-hero-eyebrow">
            <Clapperboard size={15} aria-hidden="true" />
            {t.creationHeroEyebrow}
          </span>
          <h1 className="creation-hero-title">{t.creationHeroTitle}</h1>
          <p className="creation-hero-tagline">{t.creationHeroTagline}</p>
        </header>
        <div className="creation-empty-composer-card">
          <div className="studio-composer-label">
            <SquarePen size={16} aria-hidden="true" />
            {t.generationComposerPromptLabel}
          </div>
          {props.composer}
        </div>
        {props.scopeShelf && <div className="creation-empty-scope-shelf">{props.scopeShelf}</div>}
      </div>
    </div>
  );
}
