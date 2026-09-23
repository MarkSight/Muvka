/**
 * F-016 单例播放：同一 group 内同一时间最多一项播放。
 *
 * Pure registry contract — no React, no real media elements: members are fake
 * `{ pause }` objects so the test states exactly which element got paused.
 */

import { describe, expect, it, vi } from "vitest";
import {
  pauseOtherPlaybackMembers,
  playbackGroupSize,
  registerPlaybackMember,
} from "./mediaPlaybackGroup";

function member() {
  return { pause: vi.fn() };
}

describe("mediaPlaybackGroup single playback (F-016)", () => {
  it("pauses every other member of the same group and spares the starter", () => {
    const first = member();
    const second = member();
    const third = member();
    const group = "playback-test-1";
    const unregister = [
      registerPlaybackMember(group, first),
      registerPlaybackMember(group, second),
      registerPlaybackMember(group, third),
    ];
    expect(playbackGroupSize(group)).toBe(3);

    pauseOtherPlaybackMembers(group, second);

    expect(second.pause).not.toHaveBeenCalled();
    expect(first.pause).toHaveBeenCalledTimes(1);
    expect(third.pause).toHaveBeenCalledTimes(1);
    for (const remove of unregister) remove();
    expect(playbackGroupSize(group)).toBe(0);
  });

  it("keeps groups isolated — another grid's video is never paused", () => {
    const mine = member();
    const other = member();
    const groupA = "playback-test-a";
    const groupB = "playback-test-b";
    const removeA = registerPlaybackMember(groupA, mine);
    const removeB = registerPlaybackMember(groupB, other);

    pauseOtherPlaybackMembers(groupA, mine);

    expect(other.pause).not.toHaveBeenCalled();
    removeA();
    removeB();
  });

  it("stops pausing a member once it unregisters (unmounted card)", () => {
    const mounted = member();
    const unmounted = member();
    const group = "playback-test-unregister";
    const removeMounted = registerPlaybackMember(group, mounted);
    const removeUnmounted = registerPlaybackMember(group, unmounted);
    removeUnmounted();

    pauseOtherPlaybackMembers(group, mounted);

    expect(unmounted.pause).not.toHaveBeenCalled();
    removeMounted();
    expect(playbackGroupSize(group)).toBe(0);
  });

  it("is a no-op for an unknown group", () => {
    expect(() => pauseOtherPlaybackMembers("playback-test-unknown", member())).not.toThrow();
    expect(playbackGroupSize("playback-test-unknown")).toBe(0);
  });
});
