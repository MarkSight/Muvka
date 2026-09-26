/**
 * 片段规划表（`clip_plan` 工作区）的读写口径：解析既有配方行，追加新生成的行。
 *
 * 数据通道：`clip_plan` 工作区的 structured → 本模块 → 编排器或创作文档任务。
 * 边界：只处理配方数组本身；工作区行的落库由命令层负责。
 */

import { type ClipBrief, ClipBriefSchema } from "@markartland/shared";

/**
 * 从工作区的 `structured.rows` 解析配方行，只返回通过 `ClipBriefSchema` 的行。
 *
 * 结构不是对象、没有 rows 数组、单行不合法都静默跳过——规划表可能存着半成品草稿，
 * 这里不抛错也不修数据。返回空数组表示没有可用配方。
 */
export function parseClipPlanRows(structured: unknown): ClipBrief[] {
  if (!structured || typeof structured !== "object") return [];
  const rows = (structured as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    const parsed = ClipBriefSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * 追加生成出来的配方，不替换既有规划表。
 *
 * id 撞名时加 `-copy-N` 后缀，标题撞名时加 ` (N)`；返回新数组，输入数组与其中的行对象都不改。
 * 原行顺序保持不变，新行按传入顺序接在后面。
 */
export function appendClipPlanRows(
  existingRows: readonly ClipBrief[],
  generatedRows: readonly ClipBrief[],
): ClipBrief[] {
  const result = [...existingRows];
  const ids = new Set(result.map((row) => row.id));
  const titles = new Set(result.map((row) => row.title));

  for (const generated of generatedRows) {
    let id = generated.id;
    let idSuffix = 2;
    while (ids.has(id)) id = `${generated.id}-copy-${idSuffix++}`;

    let title = generated.title;
    let titleSuffix = 2;
    while (titles.has(title)) title = `${generated.title} (${titleSuffix++})`;

    const row = { ...generated, id, title };
    result.push(row);
    ids.add(id);
    titles.add(title);
  }
  return result;
}
