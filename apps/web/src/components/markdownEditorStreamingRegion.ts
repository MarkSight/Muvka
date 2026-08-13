export type StreamingTargetRange = { start: number; end: number };
export type StreamingRegion = "whole" | StreamingTargetRange;

/** Resolve the read-only streaming region without depending on an editor UI. */
export function resolveStreamingRegion(
  documentLength: number,
  targetRange?: StreamingTargetRange,
): StreamingRegion {
  if (!targetRange) return "whole";
  if (targetRange.start <= 0 && targetRange.end >= documentLength) return "whole";

  return {
    start: Math.max(0, Math.min(documentLength, targetRange.start)),
    end: Math.max(0, Math.min(documentLength, Math.max(targetRange.start, targetRange.end))),
  };
}

/**
 * Merge generated text into a target range while retaining edits outside it.
 * This intentionally uses an interval-level comparison rather than pretending
 * to be a general-purpose three-way text merge.
 */
export function mergeStreamedRegion(
  baseDraft: string,
  region: StreamingRegion,
  streamedText: string,
  userEditedDraft: string,
): { merged: string; overwritten: boolean } {
  if (region === "whole") return { merged: streamedText, overwritten: false };

  const baseStart = Math.max(0, Math.min(baseDraft.length, region.start));
  const baseEnd = Math.max(baseStart, Math.min(baseDraft.length, region.end));

  const baseRegion = baseDraft.slice(baseStart, baseEnd);
  const regionCandidate = baseRegion ? userEditedDraft.indexOf(baseRegion) : -1;
  const start =
    regionCandidate >= 0
      ? regionCandidate
      : Math.max(0, Math.min(userEditedDraft.length, region.start));
  const end =
    regionCandidate >= 0
      ? start + baseRegion.length
      : Math.max(start, Math.min(userEditedDraft.length, region.end));
  const editedRegion = userEditedDraft.slice(start, end);
  const adjacentStart = Math.max(0, baseStart - 1);
  const adjacentEnd = Math.min(baseDraft.length, baseEnd + 1);
  const editedAdjacent = userEditedDraft.slice(
    Math.max(0, start - 1),
    Math.min(userEditedDraft.length, end + 1),
  );
  const baseAdjacent = baseDraft.slice(adjacentStart, adjacentEnd);
  const overwritten = editedRegion !== baseRegion || editedAdjacent !== baseAdjacent;

  return {
    merged: `${userEditedDraft.slice(0, start)}${streamedText}${userEditedDraft.slice(end)}`,
    overwritten,
  };
}
