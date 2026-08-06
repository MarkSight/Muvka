import type { MarkArtLandDb } from "@markartland/db";
import type { TaskCenter } from "@markartland/tasks";
import { NextResponse } from "next/server";
import { PromptGenerationError, enqueueObjectPromptGeneration } from "./promptGeneration";
import { singleTaskSubmission } from "./taskSubmission";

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
    return NextResponse.json({ error: code, message }, { status });
  }
}
