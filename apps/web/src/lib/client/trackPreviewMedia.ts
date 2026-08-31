/*
 * D-004/D-005: what a video track's main preview slot shows. Pure — no React,
 * no queries. Owned here so the production page and its tests agree on one
 * rule instead of re-deriving it inline.
 */

export interface TrackPreviewMedia {
  src: string | null;
  kind: "video" | "image";
  /** the state of the media actually being shown, not of the enclosing job */
  state: string;
}

/**
 * Two rules, in order:
 *
 *  - A finished take is the track's real result. It keeps its own state, so a
 *    later failed regeneration never hides a video the user already chose.
 *  - A failed track with no take shows nothing. The storyboard still-frame is
 *    a useful stand-in while a track is pending, but under a "failed" badge it
 *    reads as a result that exists, so it is dropped entirely.
 */
export function trackPreviewMedia(input: {
  trackState: string;
  storyboardImagePath: string | null | undefined;
  result?: { filePath: string | null; state?: string } | null;
}): TrackPreviewMedia {
  if (input.result?.filePath) {
    return { src: input.result.filePath, kind: "video", state: input.result.state ?? "succeeded" };
  }
  if (input.trackState === "failed") return { src: null, kind: "image", state: "failed" };
  return { src: input.storyboardImagePath ?? null, kind: "image", state: input.trackState };
}
