import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("project home global settings access", () => {
  it("exposes global settings through the shared AccountDock owner", () => {
    const projectSource = read("src/app/projects/page.tsx");
    const accountSource = read("src/components/shell/AccountDock.tsx");

    expect(projectSource).toContain('import { AccountDock } from "@/components/shell/AccountDock"');
    expect(projectSource).toContain("account={<AccountDock />}");
    expect(projectSource).not.toContain("<SettingsModal");
    expect(accountSource).toContain(
      'import { SettingsModal } from "@/components/settings/SettingsModal"',
    );
    expect(accountSource).toContain("setSettingsOpen(true)");
    expect(accountSource).toContain("<SettingsModal");
  });

  it("shows unpublished objectized templates as locked previews outside creatable scenarios", () => {
    const source = read("src/app/projects/page.tsx");

    expect(source).toContain("const publishedScenarios");
    expect(source).toMatch(/const selectable = (useMemo\(\s*\(\) => )?publishedScenarios\.filter/);
    expect(source).toContain("const templateScenarios");
    expect(source).toContain("!s.published && s.available");
    expect(source).toContain("scenarioTemplateLocked");
    expect(source).toContain("scenario.objectGraph.objects.length");
    expect(source).toContain("scenario.stageGraph.nodes.length");
  });

  it("allows SettingsModal to render without project-bound sections", () => {
    const source = read("src/components/settings/SettingsModal.tsx");

    expect(source).toContain("projectId?: string");
    // D-003 unified the connection tabs: the modal opens on the single API
    // connections entry when launched without a project context.
    expect(source).toContain('projectId ? "project" : "connections"');
    expect(source).toContain('id: "project" as const');
    expect(source).toContain('id: "usage" as const');
    expect(source).toContain('activeSection === "project" && projectId');
    expect(source).toContain('activeSection === "usage" && projectId');
  });
});
