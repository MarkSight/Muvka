"use client";

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";

/** Project-level planning docs the agent streams live, keyed by `${kind}:${projectId}`. */
const STREAMED_WORKSPACE_KINDS = new Set(["skeleton", "strategy"]);

interface Workspace {
  id: string;
  kind: string;
  content: string;
  version: number;
  updatedAt: number;
}

type WorkspaceTab = {
  kind: string;
  label: string;
  children?: ReactNode;
};

/**
 * Fixed-tab markdown workspaces (project-level planning documents). Content
 * renders as formatted markdown, while custom tabs can mount adjacent project
 * tools in the same tab bar.
 */
export function WorkspaceTabs({
  projectId,
  tabs,
}: {
  projectId: string;
  tabs: WorkspaceTab[];
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const first = tabs[0]?.kind ?? "";
  const [active, setActive] = useState(first);
  const activeTab = tabs.find((tab) => tab.kind === active) ?? tabs[0];
  const isWorkspaceTab = !activeTab?.children;

  // D-008: unsaved drafts survive tab switches. Keyed `${projectId}:${kind}`
  // so drafts never cross projects; a successful save clears the entry, a
  // failed save keeps it (the editor stays in edit mode with the draft).
  const draftsRef = useRef(new Map<string, { draft: string; editing: boolean }>());
  const [, setDraftVersion] = useState(0);
  const draftKey = `${projectId}:${active}`;
  const touchDrafts = () => setDraftVersion((version) => version + 1);

  const workspace = useQuery({
    queryKey: ["workspace", projectId, active],
    queryFn: () =>
      api<{ workspace: Workspace | null }>(`/api/projects/${projectId}/workspaces/${active}`),
    enabled: isWorkspaceTab,
  });

  const save = useMutation({
    mutationFn: (content: string) =>
      api(`/api/projects/${projectId}/workspaces/${active}`, {
        method: "PUT",
        json: { content, expectedVersion: workspace.data?.workspace?.version ?? 0 },
      }),
    onSuccess: () => {
      draftsRef.current.delete(draftKey);
      queryClient.invalidateQueries({ queryKey: ["workspace", projectId, active] });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToSaveWorkspace;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "workspace-save" });
    },
  });

  const stream = useGenerationStream(
    isWorkspaceTab && STREAMED_WORKSPACE_KINDS.has(active) ? `${active}:${projectId}` : null,
  );
  const content = workspace.data?.workspace?.content ?? "";
  const cached = draftsRef.current.get(draftKey);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1 border-b border-line">
        {tabs.map((tab) => (
          <button
            type="button"
            key={tab.kind}
            className={`tab rounded-full ${active === tab.kind ? "tab-active" : ""}`}
            onClick={() => setActive(tab.kind)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {activeTab?.children ??
        (workspace.isError ? (
          // D-012: a failed read is NOT an empty document — no editable editor,
          // no generate entry; offer retry and keep the previous cache hidden
          // behind an explicit stale notice.
          <div
            className="panel min-h-[60vh] space-y-3 p-4"
            data-testid="workspace-load-error"
            role="alert"
          >
            <p className="text-sm text-status-warning-fg">{t.failedToLoadWorkspace}</p>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => void workspace.refetch()}
            >
              {t.retry}
            </button>
          </div>
        ) : workspace.isLoading ? (
          <LoadingPanel label={t.loading} className="min-h-[60vh]" />
        ) : (
          <MarkdownEditor
            key={`${projectId}-${active}`}
            content={content}
            heading={activeTab?.label}
            saving={save.isPending}
            onSave={({ content }) => save.mutateAsync(content)}
            heightClass="min-h-[60vh]"
            draftState={{
              value: cached?.draft ?? "",
              editing: cached?.editing ?? false,
              onChange: (value) => {
                draftsRef.current.set(draftKey, { draft: value, editing: true });
                touchDrafts();
              },
              onEditingChange: (editing) => {
                if (editing) {
                  draftsRef.current.set(draftKey, {
                    draft: cached?.draft ?? "",
                    editing: true,
                  });
                } else {
                  draftsRef.current.delete(draftKey);
                }
                touchDrafts();
              },
            }}
            streaming={stream ? { text: stream.text, active: isStreaming(stream) } : undefined}
            viewToolbar={
              !content.trim() &&
              !isStreaming(stream) && (
                <CreativeDocumentGenerateButton
                  projectId={projectId}
                  target={active as "skeleton" | "strategy"}
                />
              )
            }
            toolbar={
              <span className="text-xs text-zinc-500">
                v{workspace.data?.workspace?.version ?? 0}
              </span>
            }
          />
        ))}
    </div>
  );
}
