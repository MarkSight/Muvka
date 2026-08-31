/*
 * D-001: how a media slot decides what to render. Pure — no React, no DOM,
 * no network. `MediaPreview` is the only caller; every other surface reaches
 * this contract through it.
 */

export type MediaRenderMode = "media" | "failure" | "placeholder";

/**
 * A generation that failed never shows a picture. `state === "failed"` wins
 * over everything, including a `src` left behind by an earlier successful
 * run or a stand-in frame borrowed from a neighbouring object: the slot
 * renders a failure notice and mounts no media element at all, so no request
 * is issued and no half-frame can flash.
 *
 * Callers that *do* have a genuinely successful result to show must pass that
 * result's own state rather than the enclosing job's state — see D-004.
 */
export function resolveMediaRenderMode(input: {
  state?: string;
  hasSrc: boolean;
  loadFailed: boolean;
}): MediaRenderMode {
  if (input.state === "failed") return "failure";
  if (input.hasSrc && !input.loadFailed) return "media";
  return "placeholder";
}

/**
 * Whether the transient load-retry timer may run. It never runs for a
 * generation that is already known to have failed — there is nothing on disk
 * to come back.
 */
export function shouldRetryMediaLoad(input: {
  state?: string;
  hasSrc: boolean;
  loadFailed: boolean;
}): boolean {
  return input.loadFailed && input.hasSrc && input.state !== "failed";
}
