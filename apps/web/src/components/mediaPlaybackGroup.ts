/*
 * Single-playback registry (首页规范与 owner 回归 F-016 单例播放).
 *
 * A result grid can hold many videos; without coordination the browser happily
 * plays all of them at once. Callers that want "at most one playing member per
 * group" register their media element under a group id and announce a start;
 * every other member of that same group is paused. Members of other groups
 * (another surface, another grid) are left untouched.
 *
 * Pure DOM coordination: no React, no timers, no fetching. `MediaPreview` is
 * the only caller — it registers its <video> element while mounted and pauses
 * its siblings before starting playback.
 */

/** The only element capability this registry needs. */
export interface PlaybackMember {
  pause: () => void;
}

/**
 * Default group every `MediaPreview` video joins unless a caller opts into a
 * narrower one (2026-09-24): at most one video plays anywhere on the site at
 * a time, not just within one grid.
 */
export const GLOBAL_VIDEO_PLAYBACK_GROUP = "site-video-playback";

const groups = new Map<string, Set<PlaybackMember>>();

/**
 * Adds one element to a playback group. The returned function removes it again
 * (call it on unmount); an empty group is dropped so the map cannot grow.
 */
export function registerPlaybackMember(group: string, member: PlaybackMember): () => void {
  let members = groups.get(group);
  if (!members) {
    members = new Set<PlaybackMember>();
    groups.set(group, members);
  }
  members.add(member);
  return () => {
    const current = groups.get(group);
    if (!current) return;
    current.delete(member);
    if (current.size === 0) groups.delete(group);
  };
}

/**
 * Announces that `member` is starting playback: every OTHER member of the same
 * group is paused exactly once. The starting member is never paused here.
 */
export function pauseOtherPlaybackMembers(group: string, member: PlaybackMember): void {
  const members = groups.get(group);
  if (!members) return;
  for (const other of members) {
    if (other === member) continue;
    other.pause();
  }
}

/** Members currently registered under one group (test/diagnostic visibility). */
export function playbackGroupSize(group: string): number {
  return groups.get(group)?.size ?? 0;
}
