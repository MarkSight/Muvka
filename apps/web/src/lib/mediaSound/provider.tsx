"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";

interface MediaSoundValue {
  muted: boolean;
  setMuted: (muted: boolean) => void;
}

const MediaSoundContext = createContext<MediaSoundValue>({
  muted: true,
  setMuted: () => {},
});

/**
 * One mute switch for every video preview on the site (2026-09-25): unmuting
 * any player unmutes all of them, current and future, instead of each player
 * carrying its own independent mute flag.
 */
export function MediaSoundProvider({ children }: { children: React.ReactNode }) {
  const [muted, setMutedState] = useState(true);

  useEffect(() => {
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

export function useMediaSound(): MediaSoundValue {
  return useContext(MediaSoundContext);
}
