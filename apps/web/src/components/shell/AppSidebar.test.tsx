/**
 * AppSidebar — shared Codex-style left sidebar.
 *
 * Verifies:
 * - All 6 slots render content in the correct order (D-002 vertical structure)
 * - Scrollable navigation area (overflow-y-auto)
 * - Status and account slots are at the bottom with top borders
 * - Responsive width classes (w-52, lg:w-60)
 * - Low-contrast panel styling (bg-panel, border-edge)
 * - className override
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

describe("AppSidebar", () => {
  /** Render the sidebar with simple text content for every slot. */
  function renderSidebar(overrides?: Partial<React.ComponentProps<typeof AppSidebar>>) {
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
        {...overrides}
      />,
    );
  }

  // -------------------------------------------------------------------------
  // 6-slot order
  // -------------------------------------------------------------------------

  it("renders all 6 slots in the correct DOM order", () => {
    renderSidebar();

    const aside = screen.getByTestId("app-sidebar");
    const testIds = Array.from(aside.children).map((el) => el.getAttribute("data-testid"));

    expect(testIds).toEqual([
      "sidebar-brand",
      "sidebar-primary-action",
      "sidebar-search",
      "sidebar-navigation",
      "sidebar-status",
      "sidebar-account",
    ]);
  });

  it("displays content passed to each slot via props", () => {
    renderSidebar();

    expect(screen.getByTestId("sidebar-brand")).toHaveTextContent("Brand");
    expect(screen.getByTestId("sidebar-primary-action")).toHaveTextContent("New Session");
    expect(screen.getByTestId("sidebar-navigation")).toHaveTextContent("Item 1");
    expect(screen.getByTestId("sidebar-status")).toHaveTextContent("Connected");
    expect(screen.getByTestId("sidebar-account")).toHaveTextContent("User");
  });

  it("renders the search slot with an input element", () => {
    renderSidebar();

    const searchSlot = screen.getByTestId("sidebar-search");
    const input = searchSlot.querySelector('input[type="search"]');
    expect(input).not.toBeNull();
    expect(input).toHaveAttribute("placeholder", "Search...");
  });

  // -------------------------------------------------------------------------
  // Scrollable navigation
  // -------------------------------------------------------------------------

  it("makes the navigation area scrollable (overflow-y-auto)", () => {
    renderSidebar();

    const navSlot = screen.getByTestId("sidebar-navigation");
    expect(navSlot.className).toContain("overflow-y-auto");
  });

  it("gives the navigation area a flex-1 grow class", () => {
    renderSidebar();

    const navSlot = screen.getByTestId("sidebar-navigation");
    expect(navSlot.className).toContain("flex-1");
  });

  // -------------------------------------------------------------------------
  // Bottom slots — status and account
  // -------------------------------------------------------------------------

  it("renders the status slot with a top border separator", () => {
    renderSidebar();

    const statusSlot = screen.getByTestId("sidebar-status");
    expect(statusSlot.className).toContain("border-t");
  });

  it("renders the account slot with a top border separator", () => {
    renderSidebar();

    const accountSlot = screen.getByTestId("sidebar-account");
    expect(accountSlot.className).toContain("border-t");
  });

  it("renders status and account slots as shrink-0 (non-scrollable)", () => {
    renderSidebar();

    expect(screen.getByTestId("sidebar-status").className).toContain("shrink-0");
    expect(screen.getByTestId("sidebar-account").className).toContain("shrink-0");
  });

  // -------------------------------------------------------------------------
  // Responsive width & panel styling
  // -------------------------------------------------------------------------

  it("applies responsive width classes (w-52, lg:w-60)", () => {
    renderSidebar();

    const aside = screen.getByTestId("app-sidebar");
    expect(aside.className).toContain("w-52");
    expect(aside.className).toContain("lg:w-60");
  });

  it("applies low-contrast panel styling (bg-panel, border-edge)", () => {
    renderSidebar();

    const aside = screen.getByTestId("app-sidebar");
    expect(aside.className).toContain("bg-panel");
    expect(aside.className).toContain("border-edge");
  });

  it("renders full viewport height (h-screen)", () => {
    renderSidebar();

    const aside = screen.getByTestId("app-sidebar");
    expect(aside.className).toContain("h-screen");
  });

  // -------------------------------------------------------------------------
  // className override
  // -------------------------------------------------------------------------

  it("accepts a custom className override", () => {
    renderSidebar({ className: "custom-sidebar-test" });

    const aside = screen.getByTestId("app-sidebar");
    expect(aside.className).toContain("custom-sidebar-test");
  });

  it("supports container sizing and accessibility state for embedded shells", () => {
    renderSidebar({
      layout: "container",
      ariaLabel: "Creation sessions",
      ariaHidden: true,
      inert: true,
    });
    const aside = screen.getByTestId("app-sidebar");
    expect(aside.className).toContain("h-full");
    expect(aside.className).toContain("w-full");
    expect(aside).toHaveAttribute("aria-label", "Creation sessions");
    expect(aside).toHaveAttribute("aria-hidden", "true");
    expect(aside).toHaveAttribute("inert");
  });

  it("does not crash when className is omitted", () => {
    expect(() => {
      render(
        <AppSidebar brand="B" primaryAction="A" search="S" navigation="N" status="S" account="A" />,
      );
    }).not.toThrow();
  });

  // -------------------------------------------------------------------------
  // Slot content with complex React nodes
  // -------------------------------------------------------------------------

  it("renders complex React nodes in every slot without error", () => {
    expect(() => {
      render(
        <AppSidebar
          brand={
            <div>
              <img alt="Logo" /> Product
            </div>
          }
          primaryAction={<button type="button">New</button>}
          search={<input type="text" placeholder="Find" />}
          navigation={
            <nav>
              <a href="/">Home</a>
            </nav>
          }
          status={<span className="text-green-400">Online</span>}
          account={
            <div>
              <img alt="Avatar" /> Admin
            </div>
          }
        />,
      );
    }).not.toThrow();

    expect(screen.getByTestId("sidebar-brand")).toHaveTextContent("Product");
    expect(screen.getByTestId("sidebar-primary-action")).toHaveTextContent("New");
    expect(screen.getByTestId("sidebar-navigation")).toHaveTextContent("Home");
    expect(screen.getByTestId("sidebar-status")).toHaveTextContent("Online");
    expect(screen.getByTestId("sidebar-account")).toHaveTextContent("Admin");
  });

  // -------------------------------------------------------------------------
  // Aside semantic element
  // -------------------------------------------------------------------------

  it("renders a semantic <aside> element", () => {
    renderSidebar();

    const aside = screen.getByTestId("app-sidebar");
    expect(aside.tagName).toBe("ASIDE");
  });
});
