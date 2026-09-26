/**
 * 在候选列表里循环取下一个 id，用于「切换候选」这类快捷键。
 *
 * 返回 null 有两种含义：候选不足 2 个（没有可切换的目标），或列表里没有可用的项；
 *   调用方拿到 null 应保持当前候选不变。
 * `currentId` 不在列表里或未传时，正向从第一个开始、反向从最后一个开始。
 * 取模前先加 `candidates.length`，保证 `direction` 为 -1 时索引不为负。
 */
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
