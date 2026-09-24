import { describe, expect, it } from "vitest";
import {
  SCOPE_SHELF_MAX_PROJECT_CARDS,
  type ScopeShelfProject,
  accessibleProjects,
  formatActivityDate,
  isSelectionPermitted,
  orderRecentProjects,
  scopeChipContent,
  scopeShelfCards,
} from "./creationScopeShelfModel";

/* D-003/D-004/D-013：排序、4 卡截断、失效过滤、选择许可与 chip 文案。 */

const DAY = 24 * 60 * 60 * 1000;

function project(overrides: Partial<ScopeShelfProject> & { id: string }): ScopeShelfProject {
  return {
    name: `Project ${overrides.id}`,
    projectType: "game_promo",
    sceneLabel: "game_promo",
    latestActivityAt: 0,
    accessible: true,
    ...overrides,
  };
}

describe("orderRecentProjects (D-003 最近活动排序)", () => {
  it("sorts by most recent activity, descending", () => {
    const ordered = orderRecentProjects([
      project({ id: "prj_old", latestActivityAt: 1 * DAY }),
      project({ id: "prj_new", latestActivityAt: 3 * DAY }),
      project({ id: "prj_mid", latestActivityAt: 2 * DAY }),
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["prj_new", "prj_mid", "prj_old"]);
  });

  it("breaks ties with a stable descending id", () => {
    const ordered = orderRecentProjects([
      project({ id: "prj_aaa", latestActivityAt: 5 * DAY }),
      project({ id: "prj_zzz", latestActivityAt: 5 * DAY }),
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["prj_zzz", "prj_aaa"]);
  });

  it("drops malformed rows without an id or a display name", () => {
    const ordered = orderRecentProjects([
      project({ id: "prj_ok", name: "Okay", latestActivityAt: 1 }),
      project({ id: "  ", name: "No id", latestActivityAt: 2 }),
      project({ id: "prj_noname", name: "   ", latestActivityAt: 3 }),
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["prj_ok"]);
  });

  it("does not mutate the input array", () => {
    const input = [
      project({ id: "prj_a", latestActivityAt: 1 }),
      project({ id: "prj_b", latestActivityAt: 2 }),
    ];
    orderRecentProjects(input);
    expect(input.map((row) => row.id)).toEqual(["prj_a", "prj_b"]);
  });
});

describe("scopeShelfCards (D-003 最多 4 张项目卡)", () => {
  it("truncates to four cards by default", () => {
    const cards = scopeShelfCards([
      project({ id: "prj_1", latestActivityAt: 5 }),
      project({ id: "prj_2", latestActivityAt: 4 }),
      project({ id: "prj_3", latestActivityAt: 3 }),
      project({ id: "prj_4", latestActivityAt: 2 }),
      project({ id: "prj_5", latestActivityAt: 1 }),
    ]);
    expect(SCOPE_SHELF_MAX_PROJECT_CARDS).toBe(4);
    expect(cards.map((row) => row.id)).toEqual(["prj_1", "prj_2", "prj_3", "prj_4"]);
  });

  it("honors a custom maximum and an empty list", () => {
    expect(scopeShelfCards([project({ id: "prj_1" })], 0)).toEqual([]);
    expect(scopeShelfCards([], 4)).toEqual([]);
  });

  it("keeps inaccessible rows visible (disabled cards, not dropped)", () => {
    const cards = scopeShelfCards([
      project({ id: "prj_locked", latestActivityAt: 2, accessible: false }),
      project({ id: "prj_open", latestActivityAt: 1, accessible: true }),
    ]);
    expect(cards.map((row) => row.id)).toEqual(["prj_locked", "prj_open"]);
  });
});

describe("accessibleProjects (失效项目过滤)", () => {
  it("keeps only accessible, well-formed rows in recent order", () => {
    const accessible = accessibleProjects([
      project({ id: "prj_b", latestActivityAt: 2, accessible: true }),
      project({ id: "prj_locked", latestActivityAt: 3, accessible: false }),
      project({ id: "prj_a", latestActivityAt: 1, accessible: true }),
    ]);
    expect(accessible.map((row) => row.id)).toEqual(["prj_b", "prj_a"]);
  });
});

describe("isSelectionPermitted (D-004 选择许可)", () => {
  const projects = [
    project({ id: "prj_open", latestActivityAt: 2, accessible: true }),
    project({ id: "prj_locked", latestActivityAt: 1, accessible: false }),
  ];

  it("always permits the private scope", () => {
    expect(isSelectionPermitted({ kind: "private" }, [])).toBe(true);
  });

  it("permits only known accessible projects", () => {
    expect(isSelectionPermitted({ kind: "project", projectId: "prj_open" }, projects)).toBe(true);
    expect(isSelectionPermitted({ kind: "project", projectId: "prj_locked" }, projects)).toBe(
      false,
    );
    expect(isSelectionPermitted({ kind: "project", projectId: "prj_ghost" }, projects)).toBe(false);
  });
});

describe("scopeChipContent (D-003 已提交折叠 chip 文案)", () => {
  const projects = [
    project({ id: "prj_open", name: "Open Project", latestActivityAt: 2, accessible: true }),
    project({ id: "prj_locked", name: "Locked Project", latestActivityAt: 1, accessible: false }),
  ];

  it("marks the private scope", () => {
    expect(scopeChipContent({ kind: "private" }, [])).toEqual({ kind: "private" });
  });

  it("shows the project name for a project scope", () => {
    expect(scopeChipContent({ kind: "project", projectId: "prj_open" }, projects)).toEqual({
      kind: "project",
      projectId: "prj_open",
      label: "Open Project",
    });
  });

  it("still names a project that lost accessibility — the scope is immutable", () => {
    expect(scopeChipContent({ kind: "project", projectId: "prj_locked" }, projects)).toEqual({
      kind: "project",
      projectId: "prj_locked",
      label: "Locked Project",
    });
  });

  it("falls back to the raw projectId when the row is gone", () => {
    expect(scopeChipContent({ kind: "project", projectId: "prj_ghost" }, projects)).toEqual({
      kind: "project",
      projectId: "prj_ghost",
      label: "prj_ghost",
    });
  });
});

describe("formatActivityDate (最近活动 UTC 日期)", () => {
  it("formats a UTC calendar date as YYYY-MM-DD", () => {
    expect(formatActivityDate(Date.UTC(2026, 8, 12))).toBe("2026-09-12");
    expect(formatActivityDate(0)).toBe("1970-01-01");
  });

  it("returns an empty string for invalid timestamps", () => {
    expect(formatActivityDate(-1)).toBe("");
    expect(formatActivityDate(Number.NaN)).toBe("");
  });
});
