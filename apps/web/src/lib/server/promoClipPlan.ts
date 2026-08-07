import { type ClipBrief, ClipBriefSchema } from "@markartland/shared";

export function parseClipPlanRows(structured: unknown): ClipBrief[] {
  if (!structured || typeof structured !== "object") return [];
  const rows = (structured as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    const parsed = ClipBriefSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Append generated recipes without replacing the existing planning table. */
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
