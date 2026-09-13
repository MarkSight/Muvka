"use client";

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { useI18n } from "@/lib/i18n/provider";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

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
      queryClient.invalidateQueries({ queryKey: ["workspace", projectId, active] });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "Failed to save workspace";
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "workspace-save" });
    },
  });

  const stream = useGenerationStream(
    isWorkspaceTab && STREAMED_WORKSPACE_KINDS.has(active) ? `${active}:${projectId}` : null,
  );
  const content = workspace.data?.workspace?.content ?? "";

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1 border-b border-edge">
        {tabs.map((tab) => (
          <button
            type="button"
            key={tab.kind}
            className={`tab ${active === tab.kind ? "tab-active" : ""}`}
            onClick={() => setActive(tab.kind)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {activeTab?.children ??
        (workspace.isLoading ? (
          <LoadingPanel label={t.loading} className="min-h-[60vh]" />
        ) : (
          <MarkdownEditor
            key={`${projectId}-${active}`}
            content={content}
            heading={activeTab?.label}
            saving={save.isPending}
            onSave={({ content }) => save.mutateAsync(content)}
            heightClass="min-h-[60vh]"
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
