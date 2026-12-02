"use client";

import { useI18n } from "@/lib/i18n/provider";
import { Pause, Play } from "lucide-react";
import { type ReactNode, createContext, useContext, useEffect, useRef, useState } from "react";

const STORAGE_KEY = "muvka_studio_motion";
const FILM = "/studio/orbital-station.mp4";
const StudioMotionContext = createContext({
  available: false,
  enabled: false,
  playable: false,
  playing: false,
  togglePlayback: () => {},
  setPaused: (_paused: boolean) => {},
});

export function useStudioMotion() {
  return useContext(StudioMotionContext);
}

export function StudioMotionProvider({ children }: { children: ReactNode }) {
  const [available, setAvailable] = useState(false);
  const [paused, setPausedState] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [failed, setFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const enabled = available && !paused;

  useEffect(() => {
    const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const syncSystem = () => setAvailable(!preference?.matches);
    const syncStorage = () => {
      try {
        setPausedState(localStorage.getItem(STORAGE_KEY) === "paused");
      } catch {
        // The switch also works for this visit when storage is unavailable.
      }
    };
    syncStorage();
    syncSystem();
    preference?.addEventListener("change", syncSystem);
    window.addEventListener("storage", syncStorage);
    return () => {
      preference?.removeEventListener("change", syncSystem);
      window.removeEventListener("storage", syncStorage);
    };
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || failed) return;
    if (!enabled) {
      video.pause();
      if (!available && video.hasAttribute("src")) {
        video.removeAttribute("src");
        video.load();
      }
      return;
    }

    let active = true;
    function syncVisibility() {
      if (!video) return;
      if (document.hidden) {
        video.pause();
        return;
      }
      if (!video.hasAttribute("src")) video.src = FILM;
      void video.play().catch((error: DOMException) => {
        if (active && error.name === "NotAllowedError") setBlocked(true);
      });
    }
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", syncVisibility);
      video.pause();
    };
  }, [available, enabled, failed]);

  function setPaused(value: boolean) {
    setPausedState(value);
    try {
      if (value) localStorage.setItem(STORAGE_KEY, "paused");
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Keep the in-memory preference.
    }
  }

  const playing = enabled && !blocked && !failed;
  function togglePlayback() {
    if (enabled && blocked) {
      void videoRef.current?.play().catch(() => setBlocked(true));
    } else {
      setPaused(playing);
    }
  }
  return (
    <StudioMotionContext.Provider
      value={{
        available,
        enabled,
        playable: available && !failed,
        playing,
        togglePlayback,
        setPaused,
      }}
    >
      <div className="studio-atmosphere" data-motion={playing ? "on" : "off"} aria-hidden="true">
        <div className="studio-film-frame">
          {!failed && (
            <video
              ref={videoRef}
              poster="/studio/amber-film.webp?v=orbit"
              preload="none"
              muted
              loop
              playsInline
              tabIndex={-1}
              onPlaying={() => setBlocked(false)}
              onError={() => setFailed(true)}
            />
          )}
        </div>
      </div>
      {children}
    </StudioMotionContext.Provider>
  );
}

export function StudioBackdropControl() {
  const { t } = useI18n();
  const { playable, playing, togglePlayback } = useStudioMotion();
  if (!playable) return null;
  const label = playing ? t.studioPauseBackdrop : t.studioPlayBackdrop;
  const Icon = playing ? Pause : Play;
  return (
    <button
      type="button"
      className="creation-icon-btn studio-film-control"
      aria-label={label}
      title={label}
      onClick={togglePlayback}
    >
      <Icon size={15} aria-hidden="true" />
    </button>
  );
}
