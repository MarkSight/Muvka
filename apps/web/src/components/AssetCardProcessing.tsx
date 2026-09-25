"use client";

import { MentionTextarea } from "@/components/MentionTextarea";
import {
  type AssetProcessingInput,
  runAssetCardProcessing,
} from "@/components/assetCardProcessingAction";
import { api } from "@/lib/api";
import { taskButtonState } from "@/lib/client/taskButtons";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, Pencil, RefreshCw, X } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";

interface ProcessableAsset {
  id: string;
  prompt: string;
  description?: string;
  errorReason?: string | null;
}

export function AssetCardProcessing({
  projectId,
  asset,
  active,
  headerLeading,
  headerMeta,
}: {
  projectId: string;
  asset: ProcessableAsset;
  active: boolean;
  headerLeading: ReactNode;
  headerMeta: ReactNode;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(asset.prompt);

  useEffect(() => {
    if (!editing) setDraft(asset.prompt);
  }, [asset.prompt, editing]);

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId] });
    queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
  };

  const process = useMutation({
    mutationFn: (input: AssetProcessingInput) =>
      runAssetCardProcessing(api, projectId, asset.id, input),
    onSuccess: invalidate,
  });

  const taskActive = active;
  const regenerateState = taskButtonState({
    label: t.regenerate,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active: taskActive,
    submitting: process.isPending,
  });
  const generateState = taskButtonState({
    label: t.generateImage,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active: taskActive,
    submitting: process.isPending,
  });

  const startEdit = () => {
    setDraft(asset.prompt);
    setEditing(true);
  };

  const saveAndRegenerate = () => {
    process.mutate(
      { prompt: draft, promptMode: "reuse" },
      {
        onSuccess: () => setEditing(false),
      },
    );
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {headerLeading}
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {headerMeta}
          <button
            type="button"
            className="btn-ghost px-1.5 py-1 text-xs"
            title={t.editPrompt}
            onClick={editing ? () => setEditing(false) : startEdit}
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            className="btn-ghost px-1.5 py-1 text-xs"
            title={regenerateState.label}
            disabled={regenerateState.disabled}
            onClick={() => process.mutate({ promptMode: "regenerate" })}
          >
            {regenerateState.busy ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <RefreshCw size={13} />
            )}
          </button>
          <button
            type="button"
            className="btn-ghost px-2 py-1 text-xs"
            title={generateState.label}
            disabled={generateState.disabled}
            onClick={() => process.mutate({ promptMode: "reuse" })}
          >
            {generateState.busy ? <Loader2 size={13} className="animate-spin" /> : "▶"}
          </button>
        </div>
      </div>

      {asset.description && (
        <p className="break-words result-content text-xs">
          <span className="font-medium text-zinc-300">{t.assetDescriptionLabel}</span>
          {asset.description}
        </p>
      )}

      {editing ? (
        <div className="space-y-1">
          <MentionTextarea
            projectId={projectId}
            className="input min-h-16 w-full resize-y font-mono text-11"
            value={draft}
            onChange={setDraft}
            placeholder={t.prompt}
          />
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="btn flex items-center gap-1 px-2 py-1 text-xs"
              disabled={regenerateState.disabled}
              onClick={saveAndRegenerate}
            >
              {regenerateState.busy ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Check size={12} />
              )}
              {regenerateState.label}
            </button>
            <button
              type="button"
              className="btn-ghost flex items-center gap-1 px-2 py-1 text-xs"
              onClick={() => setEditing(false)}
            >
              <X size={12} />
              {t.cancel}
            </button>
          </div>
        </div>
      ) : (
        asset.prompt && (
          <details className="text-xs text-zinc-500">
            <summary className="cursor-pointer">{t.assetPromptLabel}</summary>
            <p className="mt-2 max-h-36 overflow-y-auto whitespace-pre-wrap break-words">
              {asset.prompt}
            </p>
          </details>
        )
      )}

      {asset.errorReason && (
        <p className="break-words text-xs text-status-danger-fg">{asset.errorReason}</p>
      )}
    </>
  );
}
