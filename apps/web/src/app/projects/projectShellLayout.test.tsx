/**
 * /projects shell layout contract — the rail may not eat the viewport.
 *
 * The page owns a flex-row shell (`flex h-screen overflow-hidden`) whose first
 * child is the shared AppSidebar. AppSidebar's `container` sizing is
 * `h-full w-full shrink-0`: correct inside a CSS grid cell (the creation home's
 * `.creation-rail`), but inside a flex row `w-full` resolves to 100% of the
 * container and `shrink-0` forbids shrinking, so the rail consumes the whole
 * viewport and <main> is laid out past the right edge where the shell's
 * `overflow-hidden` hides it.
 *
 * Measured regression (1600px viewport): aside 1600px wide, main at x=1600 with
 * width 64px. The project list and the create form were invisible, so clicking
 * "New project" looked like a no-op.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/AdminPreview", () => ({ AdminPreview: () => null }));
vi.mock("@/components/settings/SettingsModal", () => ({ SettingsModal: () => null }));

import { api } from "@/lib/api";
import ProjectsPage from "./page";

// Desktop viewport: the unified sidebar auto-collapses below 1280px (sidebarCollapse.ts).
window.innerWidth = 1440;

const apiMock = vi.mocked(api);

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ProjectsPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockImplementation(async (input: string) => {
    if (input === "/api/projects") return { projects: [], trashedProjects: [] };
    if (input === "/api/scenarios") return { scenarios: [] };
    return {};
  });
  // AccountDock's useCurrentUser reads /api/auth/me through the global fetch
  // (not the `api` wrapper) and shares the ["me"] query key with the page.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ user: { id: "usr_1", name: "U" } }))),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/projects shell layout", () => {
  it("keeps viewport sizing on the rail inside the flex-row shell", () => {
    renderPage();

    const sidebar = screen.getByTestId("app-sidebar");
    const main = document.querySelector("main");
    const shell = sidebar.parentElement;

    // The rail and the content column are flex siblings of one clipped shell.
    expect(shell?.className).toContain("flex");
    expect(shell?.className).toContain("overflow-hidden");
    expect(main?.parentElement).toBe(shell);

    // Viewport sizing is `h-screen w-52 lg:w-60`. Container sizing would put
    // `w-full` here, which collapses <main> to zero content width off-screen.
    expect(sidebar.className).toContain("w-52");
    expect(sidebar.className).toContain("lg:w-60");
    expect(sidebar.className).not.toContain("w-full");

    // <main> keeps the shrinkable, growable half of the pair.
    expect(main?.className).toContain("flex-1");
    expect(main?.className).toContain("min-w-0");
  });

  it("renders the create form inside <main>, so opening it is visible", () => {
    renderPage();

    const main = document.querySelector("main") as HTMLElement;
    expect(main.querySelector("input")).toBeNull();

    fireEvent.click(within(screen.getByTestId("sidebar-primary-action")).getByRole("button"));

    // The form belongs to the content column; rendering it outside <main> (or
    // behind a rail that owns the viewport) makes the click look like a no-op.
    expect(main.querySelector("input")).not.toBeNull();
  });
});
