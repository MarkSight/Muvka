import { create } from "zustand";
import type { AnnouncerPoliteness } from "./types";

interface StatusAnnouncerState {
  politeText: string;
  assertiveText: string;
  nonce: number;
  mounted: boolean;
  announce: (text: string, politeness?: AnnouncerPoliteness) => void;
  setMounted: (mounted: boolean) => void;
  reset: () => void;
}

export const useStatusAnnouncerStore = create<StatusAnnouncerState>((set) => ({
  politeText: "",
  assertiveText: "",
  nonce: 0,
  mounted: false,
  announce: (text, politeness = "polite") => {
    if (politeness !== "polite" && politeness !== "assertive") {
      throw new TypeError(`announcer politeness is invalid: ${String(politeness)}`);
    }
    const value = text.trim();
    if (!value) return;
    set((state) => ({
      politeText: politeness === "polite" ? value : state.politeText,
      assertiveText: politeness === "assertive" ? value : state.assertiveText,
      nonce: state.nonce + 1,
    }));
  },
  setMounted: (mounted) => set({ mounted }),
  reset: () => set({ politeText: "", assertiveText: "", nonce: 0, mounted: false }),
}));
