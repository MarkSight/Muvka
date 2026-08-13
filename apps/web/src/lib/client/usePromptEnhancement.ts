/**
 * E06 wiring: the enhance-on candidate loop shared by the production page.
 *
 * D-004/D-005/D-006/D-008/D-009: submit a `reviewMode` prompt-generation, follow
 * the candidate through the `prompt_review:{kind}:{id}` stream (zero DB writes),
 * and only write the accepted text back through the caller's commit hook. Memory
 * (D-002) and history (D-014) are written on success only.
 */

import type { GenerationBarSubmission } from "@/components/GenerationBar";
import { api } from "@/lib/api";
import type { PromptTargetKind } from "@markartland/shared";
import { joinNegativeSegment } from "@markartland/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { pushHistory } from "./genBarHistory";
import { writeGenerationBarMemory } from "./generationBarState";
import { useGenerationStream } from "./generationStream";
import type { ReviewStatus } from "./promptReviewState";

export interface PromptEnhancementTarget {
  kind: PromptTargetKind;
  id: string;
}

export interface PromptEnhancementOptions {
  projectId: string;
  target: PromptEnhancementTarget;
  /** current field value (feeds the D-009 before-snapshot and negative joining) */
  value: string;
  /** write the accepted text back through the existing PATCH owner; may throw. */
  commitPrompt: (finalText: string) => Promise<void>;
  /** react-query keys to invalidate after a successful write-back. */
  invalidateKeys?: unknown[][];
  /** D-023: what the last submission asked for (translation preview). */
  translateTo?: "en" | "zh" | null;
}

interface ReviewSliceView {
  status: ReviewStatus;
  after: string;
  error: string | null;
}

/**
 * Map a live stream slice onto the review status machine. Pure for testability.
 * A done slice with text is `ready`; a missing slice stays as-is (`idle`).
 */
export function reviewSliceView(
  slice: { status: string; text: string; error?: string } | null,
): ReviewSliceView | null {
  if (!slice) return null;
  if (slice.status === "error") {
    return { status: "error", after: slice.text, error: slice.error ?? "generation_failed" };
  }
  if (slice.status === "done") {
    return { status: "ready", after: slice.text, error: null };
  }
  return { status: "generating", after: slice.text, error: null };
}

/** D-020: fold a non-empty negative prompt into the accepted text before commit. */
export function applyNegativePrompt(finalText: string, negativePrompt: string): string {
  return negativePrompt.trim() ? joinNegativeSegment(finalText, negativePrompt) : finalText;
}

export function usePromptEnhancement({
  projectId,
  target,
  value,
  commitPrompt,
  invalidateKeys,
  translateTo,
}: PromptEnhancementOptions) {
  const queryClient = useQueryClient();
  const streamKey = `prompt_review:${target.kind}:${target.id}`;
  const slice = useGenerationStream(streamKey);
  const [status, setStatus] = useState<ReviewStatus>("idle");
  const [after, setAfter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [beforeSnapshot, setBeforeSnapshot] = useState<string>("");
  // Last submission params: needed to persist memory on success.
  const [lastParams, setLastParams] = useState<GenerationBarSubmission | null>(null);

  // Drive the status machine from the stream slice (D-005/D-006).
  useEffect(() => {
    if (!lastParams) return;
    const view = reviewSliceView(slice);
    if (!view) return;
    if (view.status === "ready") {
      setStatus("ready");
      setAfter(view.after);
      setError(null);
    } else if (view.status === "error") {
      setStatus("error");
      setError(view.error);
      setAfter("");
    } else {
      setStatus("generating");
      setAfter(view.after);
      setError(null);
    }
  }, [slice, lastParams]);

  const submitMutation = useMutation({
    mutationFn: (submission: GenerationBarSubmission) =>
      api(`/api/projects/${projectId}/prompts/generate`, {
        method: "POST",
        json: {
          target: { kind: target.kind, id: target.id },
          mode: "generate",
          reviewMode: submission.reviewMode,
          translateTo: submission.translateTo ?? translateTo ?? null,
          authoringModel: submission.params.modelRef || null,
        },
      }),
    onSuccess: (_data, submission) => {
      if (submission.reviewMode) {
        // Candidate arrives via the stream; zero DB writes until acceptance.
        setBeforeSnapshot(value);
        setLastParams(submission);
        setStatus("generating");
      } else {
        // Direct-write path: the task itself writes; refresh queries.
        setStatus("idle");
        setLastParams(null);
        for (const key of invalidateKeys ?? []) queryClient.invalidateQueries({ queryKey: key });
      }
    },
    onError: (submitError: unknown) => {
      setStatus("error");
      setError(submitError instanceof Error ? submitError.message : "generation_failed");
      setLastParams(null);
    },
  });

  const accept = async (finalText: string) => {
    if (!lastParams) return;
    const negative = lastParams.params.negativePrompt;
    const textToCommit = applyNegativePrompt(finalText, negative);
    try {
      await commitPrompt(textToCommit);
      const p = lastParams.params;
      writeGenerationBarMemory(projectId, target.kind, {
        aspect: p.aspect,
        durationOrCount: p.durationOrCount,
        modelRef: p.modelRef,
        candidateCount: p.candidateCount,
        enhanceMode: p.enhanceMode,
        negativePromptEnabled: Boolean(p.negativePrompt),
      });
      pushHistory(projectId, target.kind, textToCommit);
      for (const key of invalidateKeys ?? []) queryClient.invalidateQueries({ queryKey: key });
      setStatus("idle");
      setLastParams(null);
      setAfter("");
    } catch (commitError) {
      setStatus("error");
      setError(commitError instanceof Error ? commitError.message : "commit_failed");
    }
  };

  const discard = () => {
    setStatus("idle");
    setLastParams(null);
    setAfter("");
    setError(null);
  };

  return {
    streamKey,
    status,
    after,
    error,
    beforeSnapshot,
    submit: submitMutation.mutate,
    submitPending: submitMutation.isPending,
    accept,
    discard,
  };
}
