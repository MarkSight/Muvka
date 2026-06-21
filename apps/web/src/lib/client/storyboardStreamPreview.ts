export interface StoryboardStreamPreview {
  title: string;
  body: string;
}

export function formatStoryboardStreamItem(item: unknown, index: number): StoryboardStreamPreview {
  if (!item || typeof item !== "object") {
    return { title: `#${index + 1}`, body: String(item ?? "") };
  }
  const row = item as Record<string, unknown>;
  const sceneNo = text(row.sceneNo);
  const order =
    typeof row.order === "number" && Number.isFinite(row.order) ? String(row.order + 1) : "";
  const title = [sceneNo, order].filter(Boolean).join("-") || `#${index + 1}`;
  const body =
    firstText(
      row.visualPrompt,
      row.videoDescription,
      row.characterAction,
      row.scene,
      row.subtitle,
    ) || JSON.stringify(item);
  return { title, body };
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    const str = text(value);
    if (str) return str;
  }
  return "";
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
