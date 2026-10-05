"use client";

/**
 * 设置 → 记忆 页面的 owner：把决策台账与上下文召回两块拼成一页。
 *
 * 数据通道：两个子组件各自打 `/api/projects/<项目 id>/agent-memory`（`resource=candidates` /
 * `decisions` / `archive` / `pins`），本组件只传项目 id 和文案词条，自己不请求、不缓存。
 * 边界：本页只管审阅与清理入口，不做记忆的提取与召回（服务端 owner 负责），也不编辑会话正文；
 * 文案的词条 key 在子组件里声明，这里只做映射，不新增第二个字典 owner。
 * 读写边界：
 *   读——决策候选、已确认决策、归档检索结果、钉列表；
 *   写——候选的编辑 / 确认 / 驳回，钉的新增 / 改序 / 停用；
 *   清除——删除候选、决策或钉都是硬删除且不可恢复（钉的删除按钮先 `window.confirm` 再发）；
 *     删一条钉立刻对同一作用域的所有读生效，且只影响这条钉：转写正文与归档内容都不动。
 * 不变量：上下文召回按会话作用域工作，作用域取当前活动会话；没有活动会话时显示归档不可用的
 *   提示而不是留空面板。
 * 渲染状态：loading / empty / error / permission_denied 由子组件各自处理；本组件额外有一个
 *   「没有活动会话」的警告态。
 * 响应式：单列堆叠（`space-y-5`），无断点分支、无动画、无触控专有分支。
 */

import {
  ContextRecallControls,
  type ContextRecallControlsLabels,
} from "@/components/agent/ContextRecallControls";
import { DecisionLog, type DecisionLogLabels } from "@/components/agent/DecisionLog";
import { useAgentConversations } from "@/components/agent/useAgentConversations";
import { useI18n } from "@/lib/i18n/provider";

/**
 * 设置 → 记忆：项目的决策台账（抽取出的候选 → 人工确认 / 驳回）与上下文召回控制（钉住的消息
 * 加归档会话检索）。这两块原来内嵌在 Agent 对话里，现在两个入口（整页控制台与停靠的对话面板）
 * 都保持纯对话界面，浏览与编辑记忆一律放到这一页。
 *
 * 上下文召回本身按会话作用域，所以这一页操作的是项目当前活动 / 选中的那个会话——与 Agent 入口
 * 默认进去的是同一个，和先前内嵌在对话里的行为一致。
 */
export function MemorySection({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const { activeSessionId } = useAgentConversations(projectId);

  const decisionLogLabels: DecisionLogLabels = {
    title: t.agentMemoryDecisionLog,
    provisional: t.agentMemoryDecisionProvisional,
    confirmed: t.agentMemoryDecisionConfirmed,
    rejected: t.agentMemoryDecisionRejected,
    source: t.agentMemoryDecisionSource,
    decisionKey: t.agentMemoryDecisionKey,
    fingerprint: t.agentMemoryDecisionFingerprint,
    edit: t.agentMemoryDecisionEdit,
    save: t.agentMemoryDecisionSave,
    confirm: t.agentMemoryDecisionConfirm,
    reject: t.agentMemoryDecisionReject,
    merge: t.agentMemoryDecisionMerge,
    keepBoth: t.agentMemoryDecisionKeepBoth,
    conflict: t.agentMemoryDecisionConflict,
    empty: t.agentMemoryDecisionEmpty,
    error: t.agentMemoryDecisionError,
    permissionDenied: t.agentMemoryDecisionPermissionDenied,
    sourceSession: t.agentMemoryDecisionSourceSession,
    sourceTurn: t.agentMemoryDecisionSourceTurn,
    loading: t.loading,
    cancel: t.cancel,
  };

  const contextRecallLabels: ContextRecallControlsLabels = {
    projectMemory: t.agentMemoryProjectMemory,
    archivedConversation: t.agentMemoryArchivedConversation,
    searchArchive: t.agentMemorySearchArchive,
    searchArchivePlaceholder: t.agentMemorySearchArchivePlaceholder,
    archiveResults: t.agentMemoryArchiveResults,
    readArchive: t.agentMemoryReadArchive,
    archiveUnavailable: t.agentMemoryArchiveUnavailable,
    archiveMetadataUnavailable: t.agentMemoryArchiveMetadataUnavailable,
    archiveFileUnavailable: t.agentMemoryArchiveFileUnavailable,
    archiveLegacyUnavailable: t.agentMemoryArchiveLegacyUnavailable,
    archiveSessionUnavailable: t.agentMemoryArchiveSessionUnavailable,
    pinnedMessages: t.agentMemoryPinnedMessages,
    unpinMessage: t.agentMemoryUnpinMessage,
    pinUnavailable: t.agentMemoryPinUnavailable,
    deletePin: t.agentMemoryDeletePin,
    deletePinConfirm: t.agentMemoryDeletePinConfirm,
    recallContext: t.agentMemoryRecallContext,
    recallTruncated: t.agentMemoryRecallTruncated,
    recallUnavailable: t.agentMemoryRecallUnavailable,
    recallTruncatedCount: t.agentMemoryRecallTruncatedCount,
    recallUnavailableCount: t.agentMemoryRecallUnavailableCount,
    loading: t.loading,
    empty: t.empty,
    error: t.toolError,
    permissionDenied: t.agentMemoryDecisionPermissionDenied,
    previousPage: t.agentMemoryPreviousPage,
    nextPage: t.agentMemoryNextPage,
    updatePin: t.agentMemoryPinMessage,
  };

  return (
    <div className="space-y-5">
      <h2 className="text-18 font-medium text-fg-heading">{t.memorySection}</h2>
      <DecisionLog projectId={projectId} labels={decisionLogLabels} />
      {/* 没有活动会话就没有召回作用域：明确说明，而不是渲染一个空面板。 */}
      {activeSessionId ? (
        <ContextRecallControls
          projectId={projectId}
          sessionId={activeSessionId}
          labels={contextRecallLabels}
        />
      ) : (
        <div className="panel border-status-warning-border bg-status-warning-soft p-3 text-13 text-status-warning-fg">
          {t.agentMemoryArchiveSessionUnavailable}
        </div>
      )}
    </div>
  );
}
