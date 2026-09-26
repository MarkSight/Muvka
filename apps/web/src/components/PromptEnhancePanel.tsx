"use client";

/**
 * E06 wiring: the enhance-on panel for a single prompt field. Combines the
 * generation bar (4 fixed controls + drawer), the reviewMode candidate stream
 * and the pre-commit diff. Pure presentation + local state: the only side
 * effects are the `commitPrompt` write (via accept/apply) and the D-002 memory /
 * D-014 history writes that happen inside the enhancement hook on success.
 */

import { usePromptEnhancement } from "@/lib/client/usePromptEnhancement";
import { useI18n } from "@/lib/i18n/provider";
import type { PromptTargetKind } from "@markartland/shared";
import {
  GenerationBar,
  type GenerationBarModelOption,
  type GenerationCapabilities,
} from "./GenerationBar";
import { PromptDiffReview, type PromptDiffStatus } from "./PromptDiffReview";

export function PromptEnhancePanel({
  projectId,
  target,
  value,
  models,
  defaultModelRef,
  capabilities,
  commitPrompt,
  invalidateKeys,
}: {
  projectId: string;
  target: { kind: PromptTargetKind; id: string };
  value: string;
  models: GenerationBarModelOption[];
  defaultModelRef: string;
  capabilities: GenerationCapabilities | null;
  commitPrompt: (finalText: string) => Promise<void>;
  invalidateKeys?: unknown[][];
}) {
  const { t } = useI18n();
  const enhance = usePromptEnhancement({
    projectId,
    target,
    value,
    commitPrompt,
    invalidateKeys,
  });

  const diffStatus: PromptDiffStatus | null =
    enhance.status === "generating" ? "generating" : enhance.status === "ready" ? "ready" : null;

  return (
    <div className="space-y-2">
      <GenerationBar
        projectId={projectId}
        target={target}
        value={value}
        models={models}
        defaultModelRef={defaultModelRef}
        capabilities={capabilities}
        onSubmit={enhance.submit}
        onApplyText={(text) => void commitPrompt(text)}
      />
      {enhance.status === "error" && (
        <p className="text-xs text-status-danger-fg">{enhance.error ?? t.operationFailed}</p>
      )}
      {diffStatus && (
        <PromptDiffReview
          before={value}
          after={enhance.after}
          status={diffStatus}
          onAccept={(finalText) => void enhance.accept(finalText)}
          onDiscard={enhance.discard}
        />
      )}
    </div>
  );
}
