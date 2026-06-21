export function formatTaskStreamItem(item: unknown): { primary: string; secondary: string } | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  return {
    primary: firstString(row.title, row.coreEvent, row.name) || JSON.stringify(row),
    secondary: firstString(row.outline, row.description, row.notes),
  };
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}
