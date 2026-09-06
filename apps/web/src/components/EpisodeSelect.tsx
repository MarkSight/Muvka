import React from "react";

export interface EpisodeSelectOption {
  id: string;
  episode: number;
  name: string;
}

export function episodeOptionLabel(episode: EpisodeSelectOption): string {
  const name = episode.name.trim();
  return name || `EP${String(episode.episode).padStart(2, "0")}`;
}

/**
 * Width owner for the episode selector: adaptive by default (fills the header
 * row's spare space, capped so it never squeezes sibling controls into
 * wrapping). Callers pass extra classes only — never their own width.
 */
const EPISODE_SELECT_LAYOUT = "input min-w-56 max-w-96 flex-1";

export function EpisodeSelect({
  episodes,
  value,
  onChange,
  className,
  ariaLabel,
}: {
  episodes: EpisodeSelectOption[];
  value: string;
  onChange: (episodeId: string) => void;
  className?: string;
  ariaLabel: string;
}) {
  return (
    <select
      className={`${EPISODE_SELECT_LAYOUT}${className ? ` ${className}` : ""}`}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      aria-label={ariaLabel}
    >
      {episodes.map((episode) => (
        <option key={episode.id} value={episode.id}>
          {episodeOptionLabel(episode)}
        </option>
      ))}
    </select>
  );
}
