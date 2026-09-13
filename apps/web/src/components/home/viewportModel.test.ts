import { describe, expect, it } from "vitest";
import {
  hasRailToggle,
  resolveInspectorMode,
  resolveRailMode,
  resolveViewportTier,
} from "./viewportModel";

/* D-011 视口编排表：全部边界值（767/768、1023/1024、1439/1440）。
 * 20260912 最终修正：>=768 左栏均为完整常驻会话列表；检查器全档 overlay。 */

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

  it("keeps the inspector as an overlay at every tier (20260912)", () => {
    expect(resolveInspectorMode("desktop")).toBe("overlay");
    expect(resolveInspectorMode("laptop")).toBe("overlay");
    expect(resolveInspectorMode("tablet")).toBe("overlay");
    expect(resolveInspectorMode("mobile")).toBe("overlay");
  });

  it("offers the history-drawer toggle only on mobile", () => {
    expect(hasRailToggle("desktop")).toBe(false);
    expect(hasRailToggle("laptop")).toBe(false);
    expect(hasRailToggle("tablet")).toBe(false);
    expect(hasRailToggle("mobile")).toBe(true);
  });
});
