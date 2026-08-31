/*
 * D-006: candidate-strip partitioning. Pure — no React, no queries.
 */

export interface CandidatePartitionInput {
  id: string;
  state: string;
  errorReason?: string | null;
  createdAt?: number;
}

export interface CandidatePartition<T extends CandidatePartitionInput> {
  /** newest first, failures removed — these are the only ones that get a tile */
  visible: T[];
  failedCount: number;
  /** first non-empty reason among the failed candidates, for a tooltip */
  failureReason: string | null;
}

/**
 * Failed candidates do not get a thumbnail tile. A track that burned twelve
 * attempts used to render twelve empty aspect-ratio boxes; they collapse into
 * a single "N candidates failed" line instead (D-007).
 */
export function partitionCandidates<T extends CandidatePartitionInput>(
  candidates: T[],
): CandidatePartition<T> {
  const sorted = [...candidates].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const visible = sorted.filter((candidate) => candidate.state !== "failed");
  const failed = sorted.filter((candidate) => candidate.state === "failed");
  const failureReason =
    failed.map((candidate) => candidate.errorReason?.trim()).find((reason) => !!reason) ?? null;
  return { visible, failedCount: failed.length, failureReason };
}

/**
 * D-008: the strip hides itself only when it would add nothing. "Nothing" is
 * measured on the *visible* candidates — a lone survivor is already shown by
 * the host's main preview — but a failure summary or a backfill entry is
 * always worth a row.
 */
export function shouldRenderCandidateStrip(input: {
  visibleCount: number;
  failedCount: number;
  isAudio: boolean;
  hasBackfillEntry: boolean;
}): boolean {
  if (input.hasBackfillEntry || input.failedCount > 0) return true;
  return input.isAudio ? input.visibleCount > 0 : input.visibleCount > 1;
}
