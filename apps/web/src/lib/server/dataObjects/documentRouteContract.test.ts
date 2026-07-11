import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { domainErrorStatus } from "./http";

const webSrc = resolve(__dirname, "..", "..", "..");
const read = (path: string) => readFileSync(resolve(webSrc, path), "utf8");

describe("versioned document route contract", () => {
  it("keeps document routes thin", () => {
    const projectWorkspace = read("app/api/projects/[projectId]/workspaces/[kind]/route.ts");
    const episodes = read("app/api/projects/[projectId]/episodes/route.ts");
    const episode = read("app/api/projects/[projectId]/episodes/[episodeId]/route.ts");
    const episodeWorkspace = read(
      "app/api/projects/[projectId]/episodes/[episodeId]/workspaces/[kind]/route.ts",
    );

    expect(projectWorkspace).toContain("saveScriptWorkspace");
    expect(episodes).toContain("saveScriptEpisode");
    expect(episode).toContain("saveScriptEpisode");
    expect(episodeWorkspace).toContain("saveEpisodeWorkspace");
    for (const route of [projectWorkspace, episode, episodeWorkspace]) {
      expect(route).toContain("domainErrorStatus");
      expect(route).not.toContain("insert(versionSnapshots)");
    }
    expect(projectWorkspace).not.toContain("update(scriptWorkspaces)");
    expect(episodes).not.toContain("insert(scriptEpisodes)");
    expect(episode).not.toContain("update(scriptEpisodes)");
    expect(episodeWorkspace).not.toContain("update(episodeProductionWorkspaces)");
  });

  it("sends current versions from all document editors", () => {
    for (const component of [
      "components/WorkspaceTabs.tsx",
      "components/EpisodeWorkspaceEditor.tsx",
      "components/EpisodeScriptsPanel.tsx",
    ]) {
      expect(read(component)).toContain("expectedVersion:");
    }
  });

  it("maps stable document errors to HTTP statuses", () => {
    expect(domainErrorStatus("invalid_input")).toBe(400);
    expect(domainErrorStatus("not_found")).toBe(404);
    expect(domainErrorStatus("version_conflict")).toBe(409);
    expect(domainErrorStatus("invalid_transition")).toBe(409);
    expect(domainErrorStatus("operation_failed")).toBe(500);
  });
});
