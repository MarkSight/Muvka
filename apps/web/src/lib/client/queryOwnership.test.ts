/**
 * Owner-consolidation tripwire (D-016, F-003/F-006/F-008).
 *
 * "Identity and the project summaries each have exactly ONE client owner" is
 * only true while no second consumer declares the cache key itself. These
 * source assertions fail the moment a page reintroduces an inline
 * `queryKey: ["me"]` / `queryKey: ["projects"]` or stops consuming the owner,
 * which is exactly how the F-003/F-006/F-008 debt appeared.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WEB_ROOT = join(__dirname, "../..");

function read(relativePath: string): string {
  return readFileSync(join(WEB_ROOT, relativePath), "utf8");
}

/** Files that must read identity/project data through the shared owners. */
const IDENTITY_CONSUMERS = [
  "app/projects/page.tsx",
  "components/AdminPreview.tsx",
  "components/settings/UsageSection.tsx",
  "components/settings/SettingsModal.tsx",
];

const PROJECT_SUMMARIES_CONSUMERS = ["app/projects/page.tsx", "app/p/[projectId]/assets/page.tsx"];

describe("identity has a single client owner (F-003/F-006)", () => {
  it.each(IDENTITY_CONSUMERS)("%s consumes lib/client/currentUser", (file) => {
    const source = read(file);
    expect(source).toContain("@/lib/client/currentUser");
  });

  it.each(IDENTITY_CONSUMERS)('%s declares no inline ["me"] query', (file) => {
    expect(read(file)).not.toMatch(/queryKey:\s*\[\s*["']me["']\s*\]/);
  });

  it("keeps the ['me'] key inside the owner module", () => {
    const owner = read("lib/client/currentUser.ts");
    expect(owner).toMatch(/queryKey:\s*\[\s*["']me["']\s*\]/);
    expect(owner).toContain("export function currentUserQueryOptions");
    expect(owner).toContain("export function useCurrentUser");
  });
});

describe("project summaries have a single client owner (F-008)", () => {
  it.each(PROJECT_SUMMARIES_CONSUMERS)("%s consumes lib/client/projects", (file) => {
    const source = read(file);
    expect(source).toContain("@/lib/client/projects");
    expect(source).toContain("projectSummariesQueryOptions");
  });

  it.each(PROJECT_SUMMARIES_CONSUMERS)('%s declares no inline ["projects"] query', (file) => {
    expect(read(file)).not.toMatch(/queryKey:\s*\[\s*["']projects["']\s*\]/);
  });

  it("invalidates the list through the owner, never a hand-written key", () => {
    const page = read("app/projects/page.tsx");
    expect(page).toContain("invalidateProjectSummaries(queryClient)");
    expect(page).not.toContain('invalidateQueries({ queryKey: ["projects"] })');
  });

  it("keeps the ['projects'] key inside the owner module", () => {
    const owner = read("lib/client/projects.ts");
    expect(owner).toContain('export const projectSummariesKey = ["projects"] as const');
  });
});

describe("projects page is the intent consumer (F-010)", () => {
  it("parses the shared intent instead of hand-rolling URLSearchParams", () => {
    const page = read("app/projects/page.tsx");
    expect(page).toContain("parseProjectListIntent");
    expect(page).toContain('data-testid="projects-search"');
  });

  it("keeps href generation in the owner module only", () => {
    expect(read("app/projects/page.tsx")).not.toContain('"/projects?');
  });
});
