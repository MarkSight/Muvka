/** 返回尚未使用的最小正集数编号，保证新增集数从空缺处连续分配。 */
export function nextAvailableEpisode(existing: Iterable<number>): number {
  const used = new Set<number>();
  for (const episode of existing) {
    if (Number.isInteger(episode) && episode > 0) used.add(episode);
  }

  let candidate = 1;
  while (used.has(candidate)) candidate += 1;
  return candidate;
}
