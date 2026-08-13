import type { MarkArtLandDb } from "@markartland/db";
import type { TaskCenter } from "@markartland/tasks";
import { NextResponse } from "next/server";
import { PromptGenerationError, enqueueObjectPromptGeneration } from "./promptGeneration";
import { singleTaskSubmission } from "./taskSubmission";

/**
 * D-024: structured moderation detail extracted from a prompt-generation error,
 * when the failing layer actually provides it. Absent on the common path — the
 * response then degrades to the existing generic `{error, message}` shape.
 */
export interface ModerationDetail {
  /** character ranges into the offending text the frontend can highlight */
  flaggedSpans?: { start: number; end: number }[];
  /** known trigger category when spans are unavailable (e.g. "疑似暴力/敏感词类") */
  moderationCategory?: string;
}

/** Duck-type the optional fields so future provider/layer errors can attach them. */
export function extractModerationDetail(error: unknown): ModerationDetail | null {
  if (!error || typeof error !== "object") return null;
  const rec = error as Record<string, unknown>;
  const spans = Array.isArray(rec.flaggedSpans)
    ? (rec.flaggedSpans as ModerationDetail["flaggedSpans"])
    : undefined;
  const category =
    typeof rec.moderationCategory === "string" && rec.moderationCategory.trim()
      ? (rec.moderationCategory as string)
      : undefined;
  if (!spans && !category) return null;
  return {
    ...(spans ? { flaggedSpans: spans } : {}),
    ...(category ? { moderationCategory: category } : {}),
  };
}

/**
 * The one HTTP shape every prompt-generation entrypoint answers with.
 *
 * `POST /prompts/generate` is the canonical route; the per-object `prompt`
 * sub-routes are thin adapters kept for existing clients. They used to hand-roll
 * their own response and skip error mapping entirely, so a
 * {@link PromptGenerationError} escaped as an opaque 500 instead of the 404/409
 * the canonical route returns — and their success payload lacked the standard
 * task-submission counters, which made `summarizeTaskSubmission` report zero
 * tasks for every single-object generation. Both halves live here now so the
 * adapters cannot drift again.
 */
export function respondToPromptGeneration(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  input: unknown,
): NextResponse {
  try {
    return NextResponse.json(
      singleTaskSubmission(enqueueObjectPromptGeneration(db, taskCenter, projectId, input)),
    );
  } catch (error) {
    const code = error instanceof PromptGenerationError ? error.code : "prompt_generation_failed";
    const message = error instanceof Error ? error.message : String(error);
    const status =
      code === "prompt_target_not_found"
        ? 404
        : code === "prompt_changed" || code === "prompt_regenerate_confirmation_required"
          ? 409
          : 400;
    const moderation = extractModerationDetail(error);
    return NextResponse.json(
      moderation ? { error: code, message, ...moderation } : { error: code, message },
      { status },
    );
  }
}
