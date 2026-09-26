/**
 * 屏幕阅读器播报区状态（zustand）：polite / assertive 两条通道各存一份待播文本，外加自增 `nonce`。
 *
 * 边界：只存文本，不渲染、不碰 DOM；`aria-live` region 在 `components/feedback/StatusAnnouncer.tsx`。
 * 设计来源：`docs/designs/2026-08-12-交互反馈与撤销原语.md` D-008/D-009。
 */

import { create } from "zustand";
import type { AnnouncerPoliteness } from "./types";

/** store 的状态形状；不导出，外部只经 `useStatusAnnouncerStore` 订阅。 */
interface StatusAnnouncerState {
  /** 最近一条 polite 档文本；空串表示还没播过。 */
  politeText: string;
  /** 最近一条 assertive 档文本；与 polite 通道互不覆盖。 */
  assertiveText: string;
  /** 每次有效播报 +1，渲染层靠它重建节点，让相同文本也能再读一次。 */
  nonce: number;
  /** 由 `FeedbackProvider` 维护；`useStatusAnnouncer` 用它判断是否已挂载。 */
  mounted: boolean;
  announce: (text: string, politeness?: AnnouncerPoliteness) => void;
  setMounted: (mounted: boolean) => void;
  reset: () => void;
}

/**
 * 播报区 store。
 *
 * `announce` 缺省用 `polite`；非法档位抛 `TypeError`，`text` trim 后为空则静默跳过且不动 `nonce`
 * （空朗读没有意义）。覆盖同档文本并 `nonce + 1`，因此同一句话重复播报也会被读出。
 * `setMounted` 只给 `FeedbackProvider` 调，`reset` 只给测试用。
 */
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
