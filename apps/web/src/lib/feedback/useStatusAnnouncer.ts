"use client";

import { useStatusAnnouncerStore } from "./statusAnnouncerStore";
import type { AnnouncerPoliteness } from "./types";

export function useStatusAnnouncer() {
  const mounted = useStatusAnnouncerStore((state) => state.mounted);
  const announce = useStatusAnnouncerStore((state) => state.announce);
  return {
    announce: (text: string, politeness?: AnnouncerPoliteness) => {
      if (!mounted) throw new Error("announcer:not_mounted");
      announce(text, politeness);
    },
  };
}
