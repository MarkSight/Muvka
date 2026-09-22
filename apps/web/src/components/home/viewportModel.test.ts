import { describe, expect, it } from "vitest";
import { closeAllDrawers, resolveExclusiveDrawer } from "./viewportModel";
import type { DrawerState } from "./viewportModel";
import { hasRailToggle, resolveRailMode, resolveViewportTier } from "./viewportModel";

/* D-011 视口编排表：全部边界值（767/768、1023/1024、1439/1440）。
 * 20260912 最终修正：>=768 左栏均为完整常驻会话列表。
 * 资产库面板移除：检查器（assets 抽屉）已随面板删除，抽屉模型只剩
 * history/account 两个。 */

describe("resolveViewportTier (D-011 four-tier breakpoints)", () => {
  it("reads below 768 as mobile", () => {
    expect(resolveViewportTier(0)).toBe("mobile");
    expect(resolveViewportTier(767)).toBe("mobile");
  });

  it("reads 768–1023 as tablet", () => {
    expect(resolveViewportTier(768)).toBe("tablet");
    expect(resolveViewportTier(1023)).toBe("tablet");
  });

  it("reads 1024–1439 as laptop", () => {
    expect(resolveViewportTier(1024)).toBe("laptop");
    expect(resolveViewportTier(1439)).toBe("laptop");
  });

  it("reads >=1440 as desktop", () => {
    expect(resolveViewportTier(1440)).toBe("desktop");
    expect(resolveViewportTier(2560)).toBe("desktop");
  });
});

describe("tier modes stay aligned with the D-011 layout table", () => {
  it("keeps the rail persistent except on mobile (20260912 修正不变)", () => {
    expect(resolveRailMode("desktop")).toBe("persistent");
    expect(resolveRailMode("laptop")).toBe("persistent");
    // tablet: the complete 232px session list remains persistent.
    expect(resolveRailMode("tablet")).toBe("persistent");
    expect(resolveRailMode("mobile")).toBe("drawer");
  });

  it("offers the history-drawer toggle only on mobile", () => {
    expect(hasRailToggle("desktop")).toBe(false);
    expect(hasRailToggle("laptop")).toBe(false);
    expect(hasRailToggle("tablet")).toBe(false);
    expect(hasRailToggle("mobile")).toBe(true);
  });
});

// ── Drawer mutual exclusion (D-004, D-013) ───────────────────────────────

const allClosed: DrawerState = {
  historyOpen: false,
  accountOpen: false,
};
const historyOpen: DrawerState = {
  historyOpen: true,
  accountOpen: false,
};
const accountOpen: DrawerState = {
  historyOpen: false,
  accountOpen: true,
};

describe("resolveExclusiveDrawer", () => {
  it("opens history and closes account", () => {
    expect(resolveExclusiveDrawer(allClosed, "history", true)).toEqual(historyOpen);
  });

  it("opens account and closes history", () => {
    expect(resolveExclusiveDrawer(allClosed, "account", true)).toEqual(accountOpen);
  });

  it("closes history drawer without affecting others", () => {
    const result = resolveExclusiveDrawer(historyOpen, "history", false);
    expect(result).toEqual(allClosed);
  });

  it("closes account drawer without affecting others", () => {
    const result = resolveExclusiveDrawer(accountOpen, "account", false);
    expect(result).toEqual(allClosed);
  });

  it("keeps other drawers closed when closing a closed drawer", () => {
    expect(resolveExclusiveDrawer(allClosed, "history", false)).toEqual(allClosed);
  });

  it("mutual exclusion: opening account while history is open closes history", () => {
    expect(resolveExclusiveDrawer(historyOpen, "account", true)).toEqual(accountOpen);
  });

  it("mutual exclusion: opening history while account is open closes account", () => {
    expect(resolveExclusiveDrawer(accountOpen, "history", true)).toEqual(historyOpen);
  });
});

describe("closeAllDrawers", () => {
  it("returns all false from a mixed state", () => {
    expect(closeAllDrawers()).toEqual(allClosed);
  });

  it("returns all false from an all-open state", () => {
    const allOpen: DrawerState = { historyOpen: true, accountOpen: true };
    expect(closeAllDrawers()).toEqual(allClosed);
  });

  it("returns all false from an already-closed state", () => {
    expect(closeAllDrawers()).toEqual(allClosed);
  });
});
