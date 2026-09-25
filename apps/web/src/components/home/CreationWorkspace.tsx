"use client";

/**
 * Creation workspace (首页会话式生成与项目选择 D-001/D-002/D-011/D-012, T-E06-F02-032;
 * 20260912 创作首页视觉重设计 — Hero 空态 + 玻璃生成卡).
 *
 * The central region of the creation home, purely props-driven (D-012):
 *   - empty state: a full-bleed CSS hero backdrop (dark surface + soft radial
 *     gradient light spots, no external imagery) with the localized headline
 *     and the glass input card centered below it, the scope pills 20px under
 *     the card;
 *   - active state: the composer stays docked at the top of the scrollable
 *     column (glass card style, pure dark backdrop, no hero) and the request
 *     timeline flows below it — the dock scrolls with the page, it does not
 *     pin over the results (2026-09-24 D-011 revision);
 *   - restore loading/failed states are props-driven (D-002 #7).
 *
 * The workspace never fetches and never owns draft state: the composer,
 * scope shelf, locked scope chip and timeline are slots supplied by
 * CreationHomeShell, which stays the single state owner.
 */

import { useI18n } from "@/lib/i18n/provider";
import type { ReactNode } from "react";
import { type CreationRestorePhase, resolveWorkspaceView } from "./creationWorkspaceModel";

export interface CreationWorkspaceProps {
  /** Restore phase of the previously submitted session (props-driven). */
  restorePhase: CreationRestorePhase;
  /** Active creation thread; `null` renders the empty generator state. */
  activeThreadId: string | null;
  /** Main generator slot (GenerationComposer owner, T-E06-F03-033). */
  composer: ReactNode;
  /** Uncommitted scope shelf slot, rendered 20px below the composer (D-003). */
  scopeShelf?: ReactNode;
  /** Locked scope chip slot for committed sessions (above the composer dock). */
  scopeChip?: ReactNode;
  /**
   * Active-session timeline content (CreationTimeline owner, T-E06-F07-037).
   * Rendered verbatim inside the scrollable timeline region.
   */
  timeline?: ReactNode;
  /** Retry affordance for the restore-failed state; hidden when absent. */
  onRetryRestore?: () => void;
}

/**
 * Placeholder slot for the timeline owner (T-E06-F07-037). It renders whatever
 * the parent passes as children so the workspace wiring can be completed
 * before the real CreationTimeline lands.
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
        <div className="creation-composer-dock">
          {props.scopeChip}
          <div className="creation-composer-dock-card">{props.composer}</div>
        </div>
        <div className="creation-workspace-timeline">
          {props.timeline ?? <CreationTimelineSlot />}
        </div>
      </div>
    );
  }

  return (
    <div className="creation-workspace" data-workspace-view="empty">
      {/* 20260912 hero backdrop: pure CSS gradient light spots, no imagery. */}
      <div className="creation-hero" aria-hidden="true" />
      <div className="creation-workspace-empty-main">
        <span className="creation-hero-eyebrow">{t.creationHeroEyebrow}</span>
        <h1 className="creation-hero-title">{t.creationHeroTitle}</h1>
        <p className="creation-hero-tagline break-words">{t.creationHeroTagline}</p>
        <div className="creation-empty-composer-card">{props.composer}</div>
        {props.scopeShelf && <div className="creation-empty-scope-shelf">{props.scopeShelf}</div>}
      </div>
    </div>
  );
}
