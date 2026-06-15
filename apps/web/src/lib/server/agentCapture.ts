import { parseEpisodeNumber } from "@markartland/shared";

export interface EpisodeCaptureRef extends Record<string, unknown> {
  scriptEpisodeId?: string;
  episode?: number;
}

export function inferEpisodeCaptureRef(
  attrs: Record<string, string>,
  userText?: string,
): EpisodeCaptureRef {
  const scriptEpisodeId = attrs.scriptEpisodeId?.trim();
  if (scriptEpisodeId) return { scriptEpisodeId };

  const attrEpisode = positiveInteger(attrs.episode) ?? parseEpisodeNumber(attrs.name ?? "");
  if (attrEpisode !== null && attrEpisode !== undefined) return { episode: attrEpisode };

  const userEpisode = lastEpisodeNumber(userText ?? "");
  return userEpisode ? { episode: userEpisode } : {};
}

function positiveInteger(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

function lastEpisodeNumber(text: string): number | null {
  let found: number | null = null;
  const pattern = /EP\s*(\d{1,4})|第\s*(\d{1,4})\s*[集话話]/gi;
  for (const match of text.matchAll(pattern)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) found = n;
  }
  return found;
}
