export function nextCandidateId(
  candidates: { id: string }[],
  currentId: string | undefined,
  direction: 1 | -1,
): string | null {
  if (candidates.length <= 1) return null;
  const index = currentId ? candidates.findIndex((candidate) => candidate.id === currentId) : -1;
  const start = index < 0 ? (direction === 1 ? 0 : candidates.length - 1) : index;
  return candidates[(start + direction + candidates.length) % candidates.length]?.id ?? null;
}
