import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { AppSidebar } from "./AppSidebar";
import { SidebarDrawer } from "./SidebarDrawer";
import {
  SIDEBAR_PREFERENCE_KEY,
  resolveSidebarCollapsed,
  setSidebarPreference,
  toggledSidebarPreference,
  useSidebarSlot,
} from "./sidebarCollapse";

/* 2026-09-24 统一侧栏折叠：一个 owner（sidebarCollapse.ts），所有 AppSidebar 宿主共用。 */

describe("sidebar collapse model", () => {
  it("auto collapses below 1280px and never collapses the mobile drawer", () => {
    expect(resolveSidebarCollapsed("auto", 1440)).toBe(false);
    expect(resolveSidebarCollapsed("auto", 1100)).toBe(true);
    expect(resolveSidebarCollapsed("collapsed", 600)).toBe(false);
    expect(resolveSidebarCollapsed("collapsed", 1600)).toBe(true);
    expect(resolveSidebarCollapsed("expanded", 900)).toBe(false);
  });

  it("a toggle that lands on the auto answer returns to auto", () => {
    expect(toggledSidebarPreference(false, 1440)).toBe("collapsed");
    expect(toggledSidebarPreference(true, 1440)).toBe("auto");
    expect(toggledSidebarPreference(true, 1100)).toBe("expanded");
    expect(toggledSidebarPreference(false, 1100)).toBe("auto");
  });
});

function CompactProbe() {
  const { collapsed } = useSidebarSlot();
  return <span data-testid="probe">{collapsed ? "compact" : "full"}</span>;
}

function renderSidebar(collapsible = true) {
  return render(
    <AppSidebar
      collapsible={collapsible}
      brand="Brand"
      primaryAction={<CompactProbe />}
      search={null}
      navigation={<span data-rail-collapsible>Label</span>}
      status={null}
      account={null}
    />,
  );
}

describe("AppSidebar collapse (unified owner)", () => {
  beforeEach(() => {
    window.innerWidth = 1440;
    act(() => setSidebarPreference("auto"));
  });
  afterEach(() => cleanup());

  it("toggles to the icon column, tells slots, and remembers the choice", () => {
    renderSidebar();
    const aside = screen.getByTestId("app-sidebar");
    expect(aside).toHaveAttribute("data-sidebar-collapsed", "false");
    expect(screen.getByTestId("probe")).toHaveTextContent("full");

    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(aside).toHaveAttribute("data-sidebar-collapsed", "true");
    expect(aside.className).toContain("w-16");
    expect(screen.getByTestId("probe")).toHaveTextContent("compact");
    expect(window.localStorage.getItem(SIDEBAR_PREFERENCE_KEY)).toBe("collapsed");

    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(aside).toHaveAttribute("data-sidebar-collapsed", "false");
    expect(window.localStorage.getItem(SIDEBAR_PREFERENCE_KEY)).toBeNull();
  });

  it("a drawer host (collapsible=false) always shows the full list and no toggle", () => {
    act(() => setSidebarPreference("collapsed"));
    renderSidebar(false);
    expect(screen.getByTestId("app-sidebar")).toHaveAttribute("data-sidebar-collapsed", "false");
    expect(screen.queryByRole("button", { name: /sidebar/i })).toBeNull();
  });
});

/* 2026-10-06 D-034：< 768px 时宿主把侧栏收成抽屉（页头汉堡按钮打开，遮罩 / Esc 关闭）。 */
describe("SidebarDrawer (narrow viewport host)", () => {
  afterEach(() => {
    cleanup();
    window.innerWidth = 1440;
  });

  function renderDrawer() {
    return render(
      <SidebarDrawer>
        <AppSidebar
          collapsible={false}
          brand="Brand"
          primaryAction={null}
          search={null}
          navigation={<span>NavItem</span>}
          status={null}
          account={null}
        />
      </SidebarDrawer>,
    );
  }

  it("renders the sidebar inline without a hamburger on desktop widths", () => {
    window.innerWidth = 1440;
    renderDrawer();
    expect(screen.getByText("NavItem")).toBeInTheDocument();
    expect(screen.queryByTestId("sidebar-drawer-toggle")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("below 768px keeps the sidebar closed until the hamburger is pressed", () => {
    window.innerWidth = 600;
    renderDrawer();
    expect(screen.queryByText("NavItem")).toBeNull();
    const toggle = screen.getByTestId("sidebar-drawer-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("NavItem")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("closes on Escape and on scrim click", () => {
    window.innerWidth = 600;
    renderDrawer();
    fireEvent.click(screen.getByTestId("sidebar-drawer-toggle"));
    // jsdom does not synthesize a native dialog close from Escape.
    const dialog = screen.getByRole("dialog") as HTMLDialogElement;
    dialog.removeAttribute("open");
    fireEvent(dialog, new Event("close"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByTestId("sidebar-drawer-toggle"));
    fireEvent.click(screen.getByTestId("sidebar-drawer-scrim"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes when resetKey changes (navigation)", () => {
    window.innerWidth = 600;
    const { rerender } = render(<SidebarDrawer resetKey="/a">x</SidebarDrawer>);
    fireEvent.click(screen.getByTestId("sidebar-drawer-toggle"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    rerender(<SidebarDrawer resetKey="/b">x</SidebarDrawer>);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("toggle clears the btn-ghost horizontal padding so the icon keeps its width", () => {
    // .btn-ghost 自带左右各 1rem 内边距：32px 的方按钮里内容区被压成 0，图标塌缩不可见
    window.innerWidth = 600;
    render(<SidebarDrawer>x</SidebarDrawer>);
    const toggle = screen.getByTestId("sidebar-drawer-toggle");
    expect(toggle.className).toMatch(/(^|\s)p-0(\s|$)/);
    expect(toggle.querySelector("svg")?.getAttribute("class") ?? "").toContain("shrink-0");
  });
});
