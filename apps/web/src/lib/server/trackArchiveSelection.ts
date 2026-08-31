/*
 * D-010: which video a track contributes to a batch download, and what that
 * file is called inside the archive. Pure - no db, no fs, no request. The
 * route validates the resulting paths against the media path policy before
 * anything is read.
 */

export interface ArchiveTrackInput {
  id: string;
  order: number;
  selectedCandidateId: string | null;
  state: string;
}

export interface ArchiveCandidateInput {
  id: string;
  trackId: string;
  filePath: string | null;
  state: string;
  createdAt?: number;
}

export interface ArchiveEntryPlan {
  trackId: string;
  candidateId: string;
  /** stored media ref, still to be resolved and policy-checked by the caller */
  filePath: string;
  name: string;
}

export interface ArchivePlan {
  entries: ArchiveEntryPlan[];
  /** tracks with no downloadable take; reported as a count, never as an error */
  skippedTrackIds: string[];
}

const MEDIA_EXTENSIONS = /\.(mp4|webm|mov|m4v)$/i;

function extensionOf(filePath: string): string {
  const withoutQuery = filePath.split(/[?#]/)[0] ?? filePath;
  const match = MEDIA_EXTENSIONS.exec(withoutQuery);
  return match ? match[0].toLowerCase() : ".mp4";
}

/**
 * The take a track actually delivers: the chosen candidate, or - when nothing
 * was ever chosen - the single finished one. Anything else (no candidate, only
 * failures, an ambiguous set of unchosen takes) is skipped rather than guessed
 * at, because a batch download must not silently pick a take the user never
 * approved.
 */
export function resolveTrackTake(
  track: ArchiveTrackInput,
  candidates: ArchiveCandidateInput[],
): ArchiveCandidateInput | null {
  const mine = candidates.filter((candidate) => candidate.trackId === track.id);
  const chosen = track.selectedCandidateId
    ? mine.find((candidate) => candidate.id === track.selectedCandidateId)
    : undefined;
  if (chosen) return chosen.state === "succeeded" && chosen.filePath ? chosen : null;
  const finished = mine.filter(
    (candidate) => candidate.state === "succeeded" && !!candidate.filePath,
  );
  return finished.length === 1 ? (finished[0] as ArchiveCandidateInput) : null;
}

/**
 * Names are `<episodeLabel>-<zero-padded track number><ext>` so an unzipped
 * folder sorts in shooting order without the viewer having to open anything.
 */
export function planTrackArchive(input: {
  tracks: ArchiveTrackInput[];
  candidates: ArchiveCandidateInput[];
  episodeLabel: string;
}): ArchivePlan {
  const ordered = [...input.tracks].sort((a, b) => a.order - b.order);
  const width = Math.max(2, String(ordered.length).length);
  const entries: ArchiveEntryPlan[] = [];
  const skippedTrackIds: string[] = [];
  for (const track of ordered) {
    const take = resolveTrackTake(track, input.candidates);
    if (!take?.filePath) {
      skippedTrackIds.push(track.id);
      continue;
    }
    entries.push({
      trackId: track.id,
      candidateId: take.id,
      filePath: take.filePath,
      name: `${input.episodeLabel}-${String(track.order + 1).padStart(width, "0")}${extensionOf(take.filePath)}`,
    });
  }
  return { entries, skippedTrackIds };
}

/** Ids of the tracks a "download selected" button would actually produce a file for. */
export function downloadableTrackIds(
  tracks: ArchiveTrackInput[],
  candidates: ArchiveCandidateInput[],
): string[] {
  return tracks.filter((track) => !!resolveTrackTake(track, candidates)).map((track) => track.id);
}
