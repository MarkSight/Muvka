import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
const css = read("./globals.css");
const markdownView = read("../components/MarkdownView.tsx");
const markdownEditor = read("../components/MarkdownEditor.tsx");
const agentConversation = read("../components/agent/AgentConversation.tsx");
const novelPage = read("./p/[projectId]/novel/page.tsx");
const workspaceTabs = read("../components/WorkspaceTabs.tsx");
const episodeWorkspaceEditor = read("../components/EpisodeWorkspaceEditor.tsx");
const episodeScriptsPanel = read("../components/EpisodeScriptsPanel.tsx");
const productionPage = read("./p/[projectId]/production/page.tsx");
const lightbox = read("../components/MediaLightbox.tsx");
const assetsPage = read("./p/[projectId]/assets/page.tsx");
const assetCardProcessing = read("../components/AssetCardProcessing.tsx");
const canvas = read("../components/canvas/InfiniteCanvas.tsx");
const settings = read("../components/settings/SettingsModal.tsx");
const tasksPage = read("./p/[projectId]/tasks/page.tsx");
const projectLayout = read("./p/[projectId]/layout.tsx");
const architecture = read("../../../../docs/ARCHITECTURE.md");
const changelog = read("../../../../CHANGELOG.md");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`, "m"));
  expect(match, `missing CSS rule: ${selector}`).not.toBeNull();
  return match?.[0] ?? "";
}

describe("system-generated result visual system", () => {
  it("defines result roles for both themes from the existing palette", () => {
    expect(css).toContain("--result-accent-opacity: 0.09");
    expect(css).toContain("--result-panel-opacity: 0.98");
    expect(css).toContain("--result-text: var(--color-zinc-200)");
    expect(css).toContain("--result-heading: var(--color-white)");
    expect(css).toContain("--result-muted: var(--color-zinc-400)");
    expect(css).toContain("--result-edge: var(--color-edge)");
    expect(css).toMatch(/\.light\s*\{[\s\S]*--result-accent-opacity: 0\.055/);
    expect(css).toMatch(/\.light\s*\{[\s\S]*--result-panel-opacity: 1/);
  });

  it("keeps result primitives paint-only and preserves compact density", () => {
    const primitives = [
      rule(".result-surface"),
      rule(".result-content"),
      rule(".result-structured"),
    ];
    const forbidden =
      /\b(padding|margin|gap|width|height|line-height|display|position|overflow|border-radius)\s*:/;
    for (const primitive of primitives) expect(primitive).not.toMatch(forbidden);
    expect(primitives[0]).not.toContain("linear-gradient");
    expect(primitives[0]).toContain(
      "background: rgb(var(--color-panel) / var(--result-panel-opacity))",
    );
    expect(primitives[1]).toContain("font-family: var(--font-content)");
    expect(primitives[2]).toContain("font-family: var(--font-ui)");
  });

  it("does not add font files or asynchronous runtime styling", () => {
    const fontFaces = css.match(/@font-face/g) ?? [];
    expect(fontFaces).toHaveLength(5);
    // T-E01-F01-001 (2026-09-25 视觉一致性改造): globals.css now
    // `@import`s the local tokens.css token file — the single numeric
    // source of truth per docs/designs/2026-09-25-视觉规范.md §11.2. That is
    // a same-origin, build-time-inlined import, not the async/cross-origin
    // stylesheet import (e.g. a remote Google Fonts @import) this assertion
    // originally guarded against, so only that one form is allowed.
    expect(css).toMatch(/^@import "\.\/tokens\.css";/m);
    const otherImports = css.match(/@import(?! "\.\/tokens\.css")/g) ?? [];
    expect(otherImports).toHaveLength(0);
  });
});

describe("canonical generated prose consumers", () => {
  it("uses semantic roles for markdown, read mode, and final Agent answers", () => {
    expect(markdownView).toContain('className="markdown-view result-content');
    expect(markdownView).toContain('className="compact-table result-structured');
    expect(markdownEditor).toContain("className={`panel result-surface p-4");
    expect(agentConversation).toContain('className="result-surface rounded-lg px-3 py-2 text-sm"');
    // Adjudicated 2026-09-21 (ST-05/D-016): 断言过期——最终 Agent 回答已改经
    // MarkdownView 渲染（markdown-view result-content 提供语义排版与
    // leading-relaxed），原始 whitespace-pre-wrap 包装层不再用于最终答案。
    // 行为等价性由 MarkdownView 自身的 result-content 类保证。
    const answerBlock = agentConversation.slice(
      agentConversation.indexOf('className="result-surface rounded-lg px-3 py-2 text-sm"'),
      agentConversation.indexOf("</TranscriptPinButton"),
    );
    expect(answerBlock).toContain("<MarkdownView");
  });

  it("leaves user messages and transient execution disclosures neutral", () => {
    expect(agentConversation).toContain("bg-accent/30 px-3 py-2 text-sm text-white");
    expect(agentConversation).toContain("rounded-md border border-edge bg-surface/40");
    const chatInput = agentConversation.slice(agentConversation.indexOf("function ChatInput"));
    expect(chatInput).not.toContain("result-surface");
    expect(chatInput).not.toContain("result-content");
  });
});

describe("Novel generated results", () => {
  it("marks bible, chapter, memory, and event results by semantic role", () => {
    expect(novelPage).toContain("panel result-surface grid grid-cols-1");
    expect(novelPage).toContain("result-surface mt-2 space-y-2 rounded p-3");
    expect(novelPage).toContain("result-content text-xs");
    expect(novelPage).toContain("result-content whitespace-pre-wrap text-sm");
    expect(novelPage).toContain("panel result-surface result-content space-y-3");
    expect(novelPage).toContain("panel result-surface result-structured overflow-x-auto");
  });

  it("preserves lazy chapter loading and neutral empty states", () => {
    expect(novelPage).toContain('queryKey: ["chapter", projectId, chapterId]');
    expect(novelPage).toContain("staleTime: 5 * 60_000");
    expect(novelPage).toContain("<LoadingPanel label={t.loading}");
    // The novel-less surface is now the shared neutral EmptyState (D-009
    // neutral empty states) instead of a bare panel div; the point of this
    // assertion is that an empty surface stays neutral, not that it uses one
    // specific class string.
    expect(novelPage).toContain('variant: "import"');
    expect(novelPage).toContain("<EmptyState");
  });
});

describe("script and production generated results", () => {
  it("reuses the canonical markdown reader for generated scripts", () => {
    expect(workspaceTabs).toContain("<MarkdownEditor");
    expect(episodeWorkspaceEditor).toContain("<MarkdownEditor");
    expect(episodeScriptsPanel).toContain("<MarkdownEditor");
  });

  it("marks populated production outputs by semantic role", () => {
    expect(productionPage).toMatch(
      /className="panel result-surface result-structured flex [^"]*items-stretch[^"]*"/,
    );
    expect(assetCardProcessing).toMatch(/className="[^"]*result-content text-xs/);
    // The storyboard shots now render as a structured table rather than a
    // result-surface panel; the track cards and the lightbox keep the role marks.
    expect(productionPage).toContain("panel result-surface result-structured flex gap-3 p-3");
    expect(productionPage).toContain("<SharedMediaLightbox");
    expect(lightbox).toContain("panel result-surface result-structured");
  });

  it("preserves progressive loading and neutral controls", () => {
    expect(productionPage).toContain("data.isLoading");
    expect(productionPage).toContain("<LoadingPanel label={t.loading}");
    expect(productionPage).toContain('className="btn-ghost bg-surface');
  });
});

describe("asset and canvas generated results", () => {
  it("marks asset cards and enlarged previews by semantic role", () => {
    expect(assetsPage).toContain(
      "panel result-surface result-structured flex min-w-0 items-stretch",
    );
    expect(assetCardProcessing).toMatch(/className="[^"]*result-content text-xs/);
    expect(assetsPage).toContain("<SharedMediaLightbox");
    expect(lightbox).toContain("panel result-surface result-structured");
  });

  it("marks generated canvas nodes and final inline answers", () => {
    expect(canvas).toContain("result-surface result-structured shadow-sm");
    expect(canvas).toContain("result-surface result-content mb-1 max-h-48");
  });

  it("keeps interface surfaces and the canvas inspector neutral", () => {
    for (const source of [settings, tasksPage, projectLayout]) {
      expect(source).not.toContain("result-surface");
      expect(source).not.toContain("result-content");
    }
    const inspector = canvas.slice(canvas.indexOf("function Inspector"));
    expect(inspector).not.toContain("result-surface");
  });
});

describe("result visual system documentation", () => {
  it("records architecture boundaries and the user-visible change", () => {
    expect(architecture).toContain("### 系统生成结果视觉层");
    expect(architecture).toContain("result-surface");
    expect(architecture).toContain("paint-only");
    expect(architecture).toContain("no additional request");
    expect(changelog).toContain("system-generated result surfaces");
    expect(changelog).toContain("light and dark themes");
  });
});
