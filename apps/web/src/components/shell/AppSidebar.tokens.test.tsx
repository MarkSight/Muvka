/**
 * AppSidebar 的 token 迁移契约（T-E04-F08-017，`docs/designs/2026-09-25-视觉规范.md`
 * §2.1 / §5.7 / §9）。
 *
 * 侧栏是全站外框的 owner：分隔线必须走 Tier-1 的 `border-line` 槽，不得再用已退役的 `border-edge`
 * 别名（守卫仍在收敛这个别名的用量）；嵌入槽位不得硬编码调色板颜色。
 * 行为断言（槽位顺序、收起开关、aria 接线）在 `AppSidebar.test.tsx` 与 `sidebarCollapse.test.tsx`，
 * 本文件不重复，只锁样式契约。
 * token 单一来源：`apps/web/src/app/tokens.css`。
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { AppSidebar } from "./AppSidebar";

// 桌面视口：统一侧栏在 < 1280px 自动收起（`sidebarCollapse.ts`）。
window.innerWidth = 1440;

afterEach(() => {
  cleanup();
});

describe("AppSidebar token migration (§2.1 层面系统 / §5.7 卡片与列表)", () => {
  /** 渲染一份最小侧栏：各槽位塞占位内容，断言只看外框与分隔线的类名。 */
  function renderSidebar() {
    return render(
      <AppSidebar
        brand="Brand"
        primaryAction="New Session"
        search={<input type="search" placeholder="Search..." />}
        navigation={
          <ul>
            <li>Item 1</li>
          </ul>
        }
        status="Connected"
        account="User"
      />,
    );
  }

  it("separates the panel from the content area with the border-line slot (§2.1)", () => {
    renderSidebar();

    const aside = screen.getByTestId("app-sidebar");
    expect(aside.className).toContain("border-line");
    expect(aside.className).not.toContain("border-edge");
  });

  it("gives the status and account dividers the border-line slot (§2.1)", () => {
    renderSidebar();

    for (const testId of ["sidebar-status", "sidebar-account"]) {
      const slot = screen.getByTestId(testId);
      expect(slot.className).toContain("border-t");
      expect(slot.className).toContain("border-line");
      expect(slot.className).not.toContain("border-edge");
    }
  });
});
