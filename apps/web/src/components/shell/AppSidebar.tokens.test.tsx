/**
 * AppSidebar — token migration contract (T-E04-F08-017, docs/designs/2026-09-25-视觉规范.md
 * §2.1 / §5.7 / §9).
 *
 * The sidebar is the app-wide chrome owner: its separators must resolve through the
 * Tier-1 `border-line` slot (never the retired `border-edge` alias, which the guard
 * still ratchets down), and its embedded slots must not hardcode palette colors.
 *
 * Behavioural assertions (slot order, collapse toggle, aria wiring) live in
 * AppSidebar.test.tsx / sidebarCollapse.test.tsx and are deliberately NOT repeated
 * here — this file locks the *styling* contract only.
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { AppSidebar } from "./AppSidebar";

// Desktop viewport: the unified sidebar auto-collapses below 1280px (sidebarCollapse.ts).
window.innerWidth = 1440;

afterEach(() => {
  cleanup();
});

describe("AppSidebar token migration (§2.1 层面系统 / §5.7 卡片与列表)", () => {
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
