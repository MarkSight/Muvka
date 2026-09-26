/**
 * 单例播放注册表：同一播放组里最多只有一个视频在播。
 *
 * 一个结果栅格里可能有很多视频，不协调的话浏览器会把它们同时放出来。想约束「每组最多一个在播」的
 * 调用方把媒体元素按组 id 注册进来，并在开始播放时广播一次，同组的其它成员会被暂停；别的组
 * （另一个界面、另一个栅格）不受影响。
 * 纯 DOM 协调：无 React、无定时器、无请求。`MediaPreview` 是唯一调用方——挂载时注册 `<video>`，
 * 开始播放前暂停同组其它成员。
 * 注意：注册表是模块级状态，卸载时必须调用注册时返回的清理函数，否则元素会被一直持有。
 */

/** 注册表只需要元素具备 `pause` 能力，不要求是真正的 `<video>`（测试可传桩对象）。 */
export interface PlaybackMember {
  pause: () => void;
}

/**
 * 默认播放组：`MediaPreview` 的视频未指定时都进这一组（2026-09-24 起）。
 * 也就是说全站在播的视频最多一个，而不只是同一个栅格内。
 */
export const GLOBAL_VIDEO_PLAYBACK_GROUP = "site-video-playback";

/** 组 id → 成员集合；组空了就删掉条目，避免 map 无限增长。 */
const groups = new Map<string, Set<PlaybackMember>>();

/**
 * 把一个元素加进播放组，返回从组里移除它的函数（在组件卸载时调用）。
 *
 * 用 `Set` 存成员，同一个元素重复注册也只会被暂停一次。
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
 * 广播「本元素开始播放」：暂停同组其它所有成员，各一次；不暂停发起者自己。
 *
 * 组不存在时什么都不做（注册与广播的先后顺序由调用方保证，先注册后广播）。
 */
export function pauseOtherPlaybackMembers(group: string, member: PlaybackMember): void {
  const members = groups.get(group);
  if (!members) return;
  for (const other of members) {
    if (other === member) continue;
    other.pause();
  }
}

/** 某个组当前的成员数，供测试与诊断查看（不参与播放逻辑）。 */
export function playbackGroupSize(group: string): number {
  return groups.get(group)?.size ?? 0;
}
