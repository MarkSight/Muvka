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
      className={className}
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
