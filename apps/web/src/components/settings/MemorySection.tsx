"use client";

import {
  ContextRecallControls,
  type ContextRecallControlsLabels,
} from "@/components/agent/ContextRecallControls";
import { DecisionLog, type DecisionLogLabels } from "@/components/agent/DecisionLog";
import { useAgentConversations } from "@/components/agent/useAgentConversations";
import { useI18n } from "@/lib/i18n/provider";

/**
 * Settings → Memory: the project's decision log (extracted candidates → human
 * confirm/reject) and context recall controls (pinned messages + archived
 * conversation search). This used to render inline inside the agent
 * conversation itself; both entry points (the full-page console and the
 * docked chat panel) now stay pure conversation surfaces, and all
 * memory-browsing/editing lives here instead.
 *
 * Context recall is scoped to a session — this tab operates on the project's
 * currently active/selected conversation (the same one the agent entry
 * points default to), mirroring what previously appeared inline in that
 * conversation.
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
      <h2 className="text-base font-medium text-white">{t.memorySection}</h2>
      <DecisionLog projectId={projectId} labels={decisionLogLabels} />
      {activeSessionId ? (
        <ContextRecallControls
          projectId={projectId}
          sessionId={activeSessionId}
          labels={contextRecallLabels}
        />
      ) : (
        <div className="panel border-status-warning-border bg-status-warning-soft p-3 text-sm text-status-warning-fg">
          {t.agentMemoryArchiveSessionUnavailable}
        </div>
      )}
    </div>
  );
}
