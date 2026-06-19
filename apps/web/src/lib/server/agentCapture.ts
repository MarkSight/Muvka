import { parseEpisodeNumber } from "@markartland/shared";

export interface EpisodeCaptureRef extends Record<string, unknown> {
  scriptEpisodeId?: string;
  episode?: number;
}

/**
 * Decide which episode a captured episode-scoped document (e.g. `<scriptPlan>`)
 * belongs to. Priority, most authoritative first:
 *
 *   1. an explicit `scriptEpisodeId` / `episode` / `name` attribute on the tag
 *      (the agent stated its target),
 *   2. an episode number written in the user's own message ("做 EP3 的导演计划"),
 *   3. the episode the user currently has selected on the production surface.
 *
 * Only when none of these resolve does the caller fall back to the
 * most-recently-updated episode — the old default that silently wrote plans to
 * the wrong EP whenever the tag carried no episode hint.
 */
export function inferEpisodeCaptureRef(
  attrs: Record<string, string>,
  userText?: string,
  surfaceScriptEpisodeId?: string,
): EpisodeCaptureRef {
  const scriptEpisodeId = attrs.scriptEpisodeId?.trim();
  if (scriptEpisodeId) return { scriptEpisodeId };

  const attrEpisode = positiveInteger(attrs.episode) ?? parseEpisodeNumber(attrs.name ?? "");
  if (attrEpisode !== null && attrEpisode !== undefined) return { episode: attrEpisode };

  const userEpisode = lastEpisodeNumber(userText ?? "");
  if (userEpisode) return { episode: userEpisode };

  const surface = surfaceScriptEpisodeId?.trim();
  return surface ? { scriptEpisodeId: surface } : {};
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
