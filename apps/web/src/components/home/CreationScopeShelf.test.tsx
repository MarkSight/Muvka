import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CreationScopeShelf, type CreationScopeShelfProps } from "./CreationScopeShelf";

// Plain react-dom/server rendering has no Next.js app router context; mirror
// the static <a> stub used by the shell tests.
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href }, children),
}));

/* D-003/D-004/D-013：私人恒第一、4 卡、88px、禁用原因、次操作、只读锁定 chip。 */

const RECENT = Date.UTC(2026, 8, 12);

function projects() {
  return [
    {
      id: "prj_alpha",
      name: "Alpha Project",
      sceneLabel: "game_promo",
      latestActivityAt: RECENT,
      accessible: true,
    },
    {
      id: "prj_beta",
      name: "Beta Project",
      sceneLabel: "comic_drama",
      latestActivityAt: RECENT - 1000,
      accessible: true,
    },
    {
      id: "prj_locked",
      name: "Locked Project",
      sceneLabel: "game_promo",
      latestActivityAt: RECENT - 2000,
      accessible: false,
    },
  ];
}

function shelfProps(overrides: Partial<CreationScopeShelfProps> = {}): CreationScopeShelfProps {
  return {
    committed: false,
    selectedScope: { kind: "private" },
    projects: projects(),
    onScopeChange: vi.fn(),
    onCreateProject: vi.fn(),
    createProjectPending: false,
    ...overrides,
  };
}

describe("CreationScopeShelf uncommitted state (D-003)", () => {
  it("renders the private card first, then recent project cards", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    expect(html).toContain('data-scope-card="private"');
    expect(html).toContain("Private creation");
    expect(html.indexOf("Private creation")).toBeLessThan(html.indexOf("Alpha Project"));
    expect(html).toContain("Alpha Project");
    expect(html).toContain("Beta Project");
    expect(html).toContain("Locked Project");
  });

  it("marks the selected scope card with aria-pressed", () => {
    const privateSelected = renderToStaticMarkup(
      <CreationScopeShelf {...shelfProps({ selectedScope: { kind: "private" } })} />,
    );
    expect(privateSelected).toContain('data-scope-card="private" aria-pressed="true"');

    const projectSelected = renderToStaticMarkup(
      <CreationScopeShelf
        {...shelfProps({ selectedScope: { kind: "project", projectId: "prj_beta" } })}
      />,
    );
    expect(projectSelected).toContain("Beta Project");
    expect(projectSelected).toContain('aria-pressed="true"');
  });

  it("disables inaccessible cards with an aria-disabled state and a reason", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    expect(html).toContain('data-accessible="false"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("No access");
    expect(html).toContain("Selectable");
  });

  it("truncates the card list to four recent projects", () => {
    const many = [1, 2, 3, 4, 5].map((index) => ({
      id: `prj_${index}`,
      name: `Project ${index}`,
      sceneLabel: "game_promo",
      latestActivityAt: RECENT - index * 1000,
      accessible: true,
    }));
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps({ projects: many })} />);
    expect((html.match(/data-scope-card="project"/g) ?? []).length).toBe(4);
    expect(html).not.toContain("Project 5");
  });

  it("keeps the card at the D-003 height with scene, date and title fallbacks", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    expect(html).toContain("h-[88px]");
    expect(html).toContain("game_promo");
    expect(html).toContain("2026-09-12");
    expect(html).toContain('title="Alpha Project"');
    expect(html).toContain("truncate");
  });

  it("offers the secondary actions and the draft-kept notice", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    expect(html).toContain('href="/projects?search=1"');
    expect(html).toContain('href="/projects"');
    expect(html).toContain("Search projects");
    expect(html).toContain("All projects");
    expect(html).toContain("New project");
    expect(html).toContain("Your draft and references will carry into the new session.");
  });

  it("renders an empty hint when no recent projects exist", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps({ projects: [] })} />);
    expect(html).toContain("No recent projects yet.");
  });
});

describe("CreationScopeShelf committed state (D-004 只读锁定 chip)", () => {
  it("collapses to a read-only lock chip for a project scope", () => {
    const html = renderToStaticMarkup(
      <CreationScopeShelf
        {...shelfProps({
          committed: true,
          selectedScope: { kind: "project", projectId: "prj_alpha" },
        })}
      />,
    );
    expect(html).toContain('data-scope-chip="project"');
    expect(html).toContain("Alpha Project");
    expect(html).toContain("aria-hidden");
    // No scope switch UI may exist for a committed session.
    expect(html).not.toContain('href="/projects"');
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toContain("data-scope-card");
  });

  it("shows the private label and falls back to the raw projectId", () => {
    const privateChip = renderToStaticMarkup(
      <CreationScopeShelf
        {...shelfProps({ committed: true, selectedScope: { kind: "private" } })}
      />,
    );
    expect(privateChip).toContain('data-scope-chip="private"');
    expect(privateChip).toContain("Private creation");

    const ghostChip = renderToStaticMarkup(
      <CreationScopeShelf
        {...shelfProps({
          committed: true,
          selectedScope: { kind: "project", projectId: "prj_ghost" },
        })}
      />,
    );
    expect(ghostChip).toContain("prj_ghost");
  });
});
