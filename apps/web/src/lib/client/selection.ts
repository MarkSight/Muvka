import { useEffect, useMemo, useState } from "react";

export function toggleSelection(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export function addManySelection(
  selected: ReadonlySet<string>,
  ids: readonly string[],
): Set<string> {
  const next = new Set(selected);
  for (const id of ids) next.add(id);
  return next;
}

export function replaceSelection(ids: readonly string[]): Set<string> {
  return new Set(ids);
}

export function clearSelection(): Set<string> {
  return new Set();
}

export function pruneSelection(
  selected: ReadonlySet<string>,
  allIds: readonly string[],
): Set<string> {
  const allowed = new Set(allIds);
  return new Set([...selected].filter((id) => allowed.has(id)));
}

export function readyIds<T>(
  rows: readonly T[],
  selected: ReadonlySet<string>,
  getId: (row: T) => string,
  isReady: (row: T) => boolean,
): string[] {
  return rows.filter((row) => selected.has(getId(row)) && isReady(row)).map(getId);
}

export function useSelection(allIds: readonly string[]) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const key = allIds.join(",");

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` encodes allIds
  useEffect(() => {
    setSelected((prev) => {
      const next = pruneSelection(prev, allIds);
      return next.size === prev.size ? prev : next;
    });
  }, [key]);

  return useMemo(
    () => ({
      selected,
      setSelected,
      toggle: (id: string) => setSelected((prev) => toggleSelection(prev, id)),
      addMany: (ids: readonly string[]) => setSelected((prev) => addManySelection(prev, ids)),
      replaceAll: (ids: readonly string[]) => setSelected(replaceSelection(ids)),
      clear: () => setSelected(clearSelection()),
    }),
    [selected],
  );
}
