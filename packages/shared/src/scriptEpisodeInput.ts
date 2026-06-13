import { parseEpisodeNumber, parseScriptItems } from "./tagged.js";

export interface NormalizedScriptEpisodeInput {
  name: string;
  episode: number | undefined;
  content: string;
  structured: Record<string, unknown> | undefined;
}

/**
 * Normalize episode writes from both tool calls and tagged chat capture.
 * Agents sometimes pass a whole <scriptItem> block as `content`; durable state
 * should store the title separately and keep content free of the XML wrapper.
 */
export function normalizeScriptEpisodeInput(
  data: Record<string, unknown>,
): NormalizedScriptEpisodeInput {
  const rawName = data.name !== undefined ? String(data.name).trim() : "";
  const rawContent = data.content !== undefined ? String(data.content).trim() : "";
  const taggedItem = parseScriptItems(rawContent)[0];
  const content = taggedItem?.content.trim() ?? rawContent;
  const name = rawName || taggedItem?.name.trim() || firstHeading(content);
  const episode =
    positiveInteger(data.episode) ??
    taggedItem?.episode ??
    parseEpisodeNumber(name) ??
    parseEpisodeNumber(content) ??
    undefined;

  return {
    name,
    episode,
    content,
    structured:
      data.structured && typeof data.structured === "object"
        ? (data.structured as Record<string, unknown>)
        : undefined,
  };
}

function positiveInteger(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

function firstHeading(content: string): string {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.replace(/^#+\s*/, "");
  }
  return "";
}
