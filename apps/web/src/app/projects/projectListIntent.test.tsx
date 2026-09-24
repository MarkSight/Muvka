/**
 * `/projects` URL intent contract (D-008/F-010).
 *
 * The home shelf only emits `projectListHref({mode})`; the projects page is the
 * single consumer. These tests drive the page from a real URL search string and
 * assert the three intents the owner defines:
 *   browse  → plain list
 *   search  → the project filter is focused (`?search=1`) / pre-filled (`?q=`)
 *   create  → the create form is already expanded inside <main>
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/AdminPreview", () => ({ AdminPreview: () => null }));
vi.mock("@/components/settings/SettingsModal", () => ({ SettingsModal: () => null }));

import { api } from "@/lib/api";
import ProjectsPage from "./page";

// Desktop viewport: the unified sidebar auto-collapses below 1280px (sidebarCollapse.ts).
window.innerWidth = 1440;

const apiMock = vi.mocked(api);
const t = DICTIONARIES.en;

function project(id: string, name: string) {
  return {
    id,
    name,
    intro: "",
    projectType: "comic_drama",
    genre: "",
    artStyle: "",
    episodeCount: 1,
    episodeDurationSec: 8,
    videoRatio: "16:9",
    imageQuality: "768P",
    deletedAt: 0,
    updatedAt: 1,
  };
}

/** Seed the URL the way a `projectListHref` link would. */
function goto(search: string) {
  window.history.replaceState({}, "", `/projects${search}`);
}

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
    if (input === "/api/projects") {
      return {
        projects: [project("prj_A", "Alpha drama"), project("prj_B", "Beta promo")],
        trashedProjects: [],
      };
    }
    if (input === "/api/scenarios") return { scenarios: [] };
    return {};
  });
  // The identity owner reads /api/auth/me through the global fetch.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ user: { id: "usr_1", name: "U", locale: "en", role: "user" } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    ),
  );
  goto("");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  goto("");
});

describe("/projects URL intent", () => {
  it("browse (no params) renders the full list with an idle filter", async () => {
    renderPage();

    expect(await screen.findByText("Alpha drama")).toBeDefined();
    expect(screen.getByText("Beta promo")).toBeDefined();
    const search = screen.getByTestId("projects-search") as HTMLInputElement;
    expect(search.value).toBe("");
    // The filter lives in the shared sidebar's search slot (D-002), not in a
    // second header control band.
    expect(within(screen.getByTestId("sidebar-search")).getByTestId("projects-search")).toBe(
      search,
    );
  });

  it("?create=1 opens the create form inside <main> on arrival", async () => {
    goto("?create=1");
    renderPage();

    expect(await screen.findByLabelText(t.projectName)).toBeDefined();
    expect(
      (document.querySelector("main") as HTMLElement).contains(
        screen.getByLabelText(t.projectName),
      ),
    ).toBe(true);
  });

  it("?search=1 focuses the project filter without a term", async () => {
    goto("?search=1");
    renderPage();

    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("projects-search")));
    expect(await screen.findByText("Alpha drama")).toBeDefined();
  });

  it("?q=<term> pre-fills the filter and narrows the list", async () => {
    goto("?q=beta");
    renderPage();

    const search = (await screen.findByTestId("projects-search")) as HTMLInputElement;
    await waitFor(() => expect(search.value).toBe("beta"));
    await waitFor(() => expect(screen.queryByText("Alpha drama")).toBeNull());
    expect(screen.getByText("Beta promo")).toBeDefined();
  });

  it("distinguishes 'no match' from 'no projects'", async () => {
    goto("?q=gamma");
    renderPage();

    expect(await screen.findByTestId("projects-search-empty")).toBeDefined();
    expect(screen.getByText(t.projectsSearchEmpty)).toBeDefined();
    expect(screen.queryByText(t.empty)).toBeNull();

    // Clearing the term restores the full list.
    fireEvent.change(screen.getByTestId("projects-search"), { target: { value: "" } });
    await waitFor(() => expect(screen.getByText("Alpha drama")).toBeDefined());
  });

  it("keeps the unfiltered empty-account message for a really empty list", async () => {
    apiMock.mockImplementation(async (input: string) => {
      if (input === "/api/projects") return { projects: [], trashedProjects: [] };
      if (input === "/api/scenarios") return { scenarios: [] };
      return {};
    });
    renderPage();

    expect(await screen.findByText(t.empty)).toBeDefined();
    expect(screen.queryByTestId("projects-search-empty")).toBeNull();
  });
});
