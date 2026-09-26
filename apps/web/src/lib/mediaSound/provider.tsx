"use client";

/**
 * 站点级视频静音开关（2026-09-25）：所有视频预览共用这一个状态，取消静音后当前与之后出现的播放器
 * 一起出声，不再是每个播放器各自存一份静音标志。
 *
 * 数据通道：本 Provider 注入 `{ muted, setMuted }` → `MediaPreview` 的 `<video muted>` 与控制按钮；
 * 用户选择写在 `localStorage` 的 `mal_video_muted`（字符串 `"true"`/`"false"`）。
 * 同构：`useState` 初值不读 `localStorage`，所以首次渲染服务端与客户端一致，不会水合不匹配；
 * 本地偏好要等挂载后的 effect 才生效（首帧按静音渲染）。
 * 边界：只管静音，不管播放/暂停（那是 `MediaPreview` 自己的状态与播放组协调）。
 */

import { createContext, useCallback, useContext, useEffect, useState } from "react";

/** context 值；`setMuted` 同时更新 state 与本地偏好。 */
interface MediaSoundValue {
  muted: boolean;
  setMuted: (muted: boolean) => void;
}

/** 默认值是「静音 + 空 setter」：脱离 Provider 使用不会抛错，只是改了不生效。 */
const MediaSoundContext = createContext<MediaSoundValue>({
  muted: true,
  setMuted: () => {},
});

/** 持有全站静音状态并注入给子树；本地偏好只有 `"false"` 才解除静音，其余值按静音处理。 */
export function MediaSoundProvider({ children }: { children: React.ReactNode }) {
  const [muted, setMutedState] = useState(true);

  useEffect(() => {
    // 只认显式的 "false"：没存过、存了别的值或读取失败都保持静音。
    const saved = window.localStorage.getItem("mal_video_muted");
    if (saved === "false") setMutedState(false);
  }, []);

  const setMuted = useCallback((next: boolean) => {
    setMutedState(next);
    window.localStorage.setItem("mal_video_muted", String(next));
  }, []);

  return (
    <MediaSoundContext.Provider value={{ muted, setMuted }}>{children}</MediaSoundContext.Provider>
  );
}

/** 读全站静音状态。脱离 `MediaSoundProvider` 时返回默认值（静音，`setMuted` 无效）。 */
export function useMediaSound(): MediaSoundValue {
  return useContext(MediaSoundContext);
}
