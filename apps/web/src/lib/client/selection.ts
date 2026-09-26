/**
 * 列表勾选状态：纯集合操作加一个 hook，供资产表、分镜表、失败任务批量重试共用。
 *
 * 数据通道：调用方的行 id 列表 → `useSelection` → 批量动作只取 `readyIds`。
 * 不变量：每个操作都返回新 `Set`，不就地修改传进来的集合，React 才认得出状态变化；
 * 行消失（换集、筛选、删除）时必须用 `pruneSelection` 剪掉，避免选中不存在的行。
 */

import { useEffect, useMemo, useState } from "react";

/** 切换单个 id：已选中就取消，否则加入；返回新集合，不改入参。 */
export function toggleSelection(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** 并入一批 id（已选中的保持选中）；重复 id 只算一次。 */
export function addManySelection(
  selected: ReadonlySet<string>,
  ids: readonly string[],
): Set<string> {
  const next = new Set(selected);
  for (const id of ids) next.add(id);
  return next;
}

/** 用给定 id 整体替换选择集（如「全选本页」）。 */
export function replaceSelection(ids: readonly string[]): Set<string> {
  return new Set(ids);
}

/** 清空选择；每次返回新集合，避免调用方之间共享同一个可变对象。 */
export function clearSelection(): Set<string> {
  return new Set();
}

/** 丢掉已经不存在的 id；列表刷新后调用，返回新集合（没有变化时同样是新对象，由调用方决定是否跳过渲染）。 */
export function pruneSelection(
  selected: ReadonlySet<string>,
  allIds: readonly string[],
): Set<string> {
  const allowed = new Set(allIds);
  return new Set([...selected].filter((id) => allowed.has(id)));
}

/**
 * 取出「既被选中又满足 `isReady`」的行 id，顺序跟随 `rows`。
 *
 * 批量动作只处理这些 id：选中但还不能执行的行（缺前置条件、正在跑）不提交，也不该报错。
 */
export function readyIds<T>(
  rows: readonly T[],
  selected: ReadonlySet<string>,
  getId: (row: T) => string,
  isReady: (row: T) => boolean,
): string[] {
  return rows.filter((row) => selected.has(getId(row)) && isReady(row)).map(getId);
}

/**
 * 持有一次列表的勾选状态，并在行集合变化时剪枝。
 *
 * 如果 `allIds` 内容变了（行新增、被筛掉、换集），effect 会丢掉不再存在的 id；集合大小没变时
 * 沿用原引用，避免无谓重渲染。切换项目或页面时组件卸载，状态随之丢弃，没有额外清理。
 */
export function useSelection(allIds: readonly string[]) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const key = allIds.join(",");

  // 只依赖派生出来的 key：allIds 每次渲染都是新数组，直接当依赖会让剪枝每次都重跑。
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
