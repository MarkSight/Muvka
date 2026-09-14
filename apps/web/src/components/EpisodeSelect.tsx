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
  disabled,
  loading,
  loadingLabel = "Loading...",
  emptyLabel = "No episodes",
}: {
  episodes: EpisodeSelectOption[];
  value: string;
  onChange: (episodeId: string) => void;
  className?: string;
  ariaLabel: string;
  disabled?: boolean;
  loading?: boolean;
  /** Translated loading label shown while episodes are being fetched. */
  loadingLabel?: string;
  /** Translated empty label shown when no episodes exist. */
  emptyLabel?: string;
}) {
  const cls = `${EPISODE_SELECT_LAYOUT}${className ? ` ${className}` : ""}`;
  if (episodes.length === 0) {
    return (
      <select className={cls} disabled aria-label={ariaLabel}>
        <option value="">{loading ? loadingLabel : emptyLabel}</option>
      </select>
    );
  }
  return (
    <select
      className={cls}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      aria-label={ariaLabel}
      disabled={disabled}
    >
      {episodes.map((episode) => (
        <option key={episode.id} value={episode.id}>
          {episodeOptionLabel(episode)}
        </option>
      ))}
    </select>
  );
}
