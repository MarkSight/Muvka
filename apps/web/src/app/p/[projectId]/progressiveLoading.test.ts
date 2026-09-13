import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const projectLoadingPath = fileURLToPath(new URL("./loading.tsx", import.meta.url));
const workspaceTabsSource = readFileSync(
  fileURLToPath(new URL("../../../components/WorkspaceTabs.tsx", import.meta.url)),
  "utf8",
);
const episodeScriptsSource = readFileSync(
  fileURLToPath(new URL("../../../components/EpisodeScriptsPanel.tsx", import.meta.url)),
  "utf8",
);
const appProvidersSource = readFileSync(
  fileURLToPath(new URL("../../../components/AppProviders.tsx", import.meta.url)),
  "utf8",
);
const projectLayoutSource = readFileSync(
  fileURLToPath(new URL("./layout.tsx", import.meta.url)),
  "utf8",
);
// The tasks-polling query moved into the shared ConnectionStatusLight
// (2026-09-13, reused on the creation home top bar too) — same query key,
// same staleness contract, just no longer inlined in this page's layout.
const connectionStatusLightSource = readFileSync(
  fileURLToPath(new URL("../../../components/ConnectionStatusLight.tsx", import.meta.url)),
  "utf8",
);
const tasksPageSource = readFileSync(
  fileURLToPath(new URL("./tasks/page.tsx", import.meta.url)),
  "utf8",
);
const agentConversationSource = readFileSync(
  fileURLToPath(new URL("../../../components/agent/AgentConversation.tsx", import.meta.url)),
  "utf8",
);
const novelPageSource = readFileSync(
  fileURLToPath(new URL("./novel/page.tsx", import.meta.url)),
  "utf8",
);
const assetsPageSource = readFileSync(
  fileURLToPath(new URL("./assets/page.tsx", import.meta.url)),
  "utf8",
);
const canvasSource = readFileSync(
  fileURLToPath(new URL("../../../components/canvas/InfiniteCanvas.tsx", import.meta.url)),
  "utf8",
);

describe("project stage progressive loading", () => {
  it("does not use one project-level fallback for every stage transition", () => {
    expect(existsSync(projectLoadingPath)).toBe(false);
  });

  it("keeps script page controls visible while workspace and episode content load", () => {
    expect(workspaceTabsSource).toContain("workspace.isLoading");
    expect(episodeScriptsSource).toContain("episodes.isLoading");
    expect(episodeScriptsSource).toContain("selected.isLoading");
    expect(workspaceTabsSource).toContain(
      'import { LoadingPanel } from "@/components/StageLoadingShell"',
    );
    expect(episodeScriptsSource).toContain(
      'import { LoadingPanel } from "@/components/StageLoadingShell"',
    );
  });

  it("reuses cached data when switching back to an already opened stage", () => {
    // A long staleTime keeps already-loaded pages "fresh", so switching back to
    // an opened stage serves the cache without a refetch (no loading flash).
    expect(appProvidersSource).toContain("staleTime: 5 * 60_000");
    // refetchOnMount stays at its default (true) on purpose: combined with the
    // staleTime above, fresh pages are served from cache on mount while a query
    // invalidated while unmounted refetches the moment its stage is reopened.
    expect(appProvidersSource).toContain("refetchOnMount: true");
    expect(appProvidersSource).not.toContain("refetchOnMount: false");
    expect(connectionStatusLightSource).toContain('queryKey: ["tasks", projectId ?? null]');
    expect(projectLayoutSource).not.toContain('queryKey: ["active-tasks", projectId]');
    expect(connectionStatusLightSource).not.toContain('queryKey: ["active-tasks"');
  });

  it("keeps the tasks table shell visible while task rows load", () => {
    expect(tasksPageSource).toContain(
      'import { LoadingPanel } from "@/components/StageLoadingShell"',
    );
    expect(tasksPageSource).toContain("<LoadingPanel label={t.loading}");
    expect(tasksPageSource).toContain("colSpan={7}");
  });

  it("uses the shared loading panel for agent history startup", () => {
    expect(agentConversationSource).toContain(
      'import { LoadingPanel } from "@/components/StageLoadingShell"',
    );
    expect(agentConversationSource).toContain("<LoadingPanel label={t.loading}");
    expect(agentConversationSource).not.toContain("Loading conversation");
  });

  it("keeps route compilation warmup in a delayed background batch", () => {
    expect(projectLayoutSource).toContain("const apiTargets");
    expect(projectLayoutSource).toContain("const routeTargets");
    expect(projectLayoutSource).toContain("6_000");
  });

  it("uses lightweight warmup and active-only polling for generated content", () => {
    const warmupSource = readFileSync(
      fileURLToPath(new URL("../../../lib/client/projectWarmup.ts", import.meta.url)),
      "utf8",
    );
    expect(projectLayoutSource).toContain("projectWarmupTargets");
    expect(warmupSource).toContain("view=summary");
    expect(warmupSource).toContain('cacheRole: "summary"');
    expect(assetsPageSource).toContain("activeOnlyQueryRefetchInterval");
    expect(canvasSource).toContain("activeOnlyQueryRefetchInterval");
    expect(novelPageSource).toContain("/chapters?view=summary");
    expect(novelPageSource).toContain("ChapterContent");
  });
});
