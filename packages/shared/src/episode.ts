/** Return the smallest positive episode number not already used. */
export function nextAvailableEpisode(existing: Iterable<number>): number {
  const used = new Set<number>();
  for (const episode of existing) {
    if (Number.isInteger(episode) && episode > 0) used.add(episode);
  }

  let candidate = 1;
  while (used.has(candidate)) candidate += 1;
  return candidate;
}
