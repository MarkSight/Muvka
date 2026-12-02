/**
 * 系统生成结果视觉层（result-surface / result-content / result-structured）的 tripwire。
 *
 * 为什么读源码而不是渲染：这套契约是「哪个组件挂了哪个语义角色 + 哪些界面不得挂」，
 * 覆盖 CSS 与十余个组件；渲染全部页面既慢又观察不到类名归属，源码文本断言能直接说清
 * 是哪一个 owner 越界或漏挂。
 * 守护的契约：三个 result 原语只负责上色（不得写 padding/width/display 这类布局属性）；
 * 只有生成结果的消费者挂语义角色，设置、任务页、项目 layout 与画布 inspector 必须保持
 * 中立；不新增字体文件、不同步引入跨源 `@import`。来源
 * docs/design-rules/DESIGN.md（§11.2 token 唯一数值来源）。
 */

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
    // 份数由 manifest 驱动：一条记录一份 @font-face，另加以 `/* 回退 */` 注释标记的回退声明。
    const manifest = JSON.parse(read("../../../../scripts/fonts/manifest.json")) as {
      fonts: unknown[];
    };
    const fontFaces = css.match(/@font-face/g) ?? [];
    const fallbacks = css.match(/\/\* 回退 \*\/\s*@font-face/g) ?? [];
    expect(fontFaces).toHaveLength(manifest.fonts.length + fallbacks.length);
    // T-E01-F01-001（2026-09-25 视觉一致性改造）：globals.css 现在 `@import` 本地
    // 的 tokens.css token 文件 —— 按 docs/design-rules/DESIGN.md §11.2，
    // 它是数值的唯一来源。这是同源、构建期内联的 import，不是本条原本要防的
    // 异步/跨源样式表 import（例如远程 Google Fonts），所以只放行这一种形式。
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
    expect(agentConversation).toContain('className="result-surface rounded-lg px-3 py-2 text-14"');
    // 2026-09-21 裁定（ST-05/D-016）：断言过期——最终 Agent 回答已改经 MarkdownView
    // 渲染（markdown-view result-content 提供语义排版与 leading-relaxed），
    // 原始 whitespace-pre-wrap 包装层不再用于最终答案。行为等价性由 MarkdownView
    // 自身的 result-content 类保证。
    const answerStart = agentConversation.indexOf(
      'className="result-surface rounded-lg px-3 py-2 text-14"',
    );
    const answerBlock = agentConversation.slice(
      answerStart,
      agentConversation.indexOf("<TranscriptPinButton", answerStart),
    );
    expect(answerBlock).toContain("<MarkdownView");
  });

  it("leaves user messages and transient execution disclosures neutral", () => {
    expect(agentConversation).toContain("bg-accent/30 px-3 py-2 text-14 text-fg-heading");
    expect(agentConversation).toContain("rounded-lg border border-line bg-surface/40");
    const chatInput = agentConversation.slice(agentConversation.indexOf("function ChatInput"));
    expect(chatInput).not.toContain("result-surface");
    expect(chatInput).not.toContain("result-content");
  });
});

describe("Novel generated results", () => {
  it("marks bible, chapter, memory, and event results by semantic role", () => {
    expect(novelPage).toContain("panel result-surface grid grid-cols-1");
    expect(novelPage).toMatch(
      /<article\s+className="[^"]*\bresult-surface\b[^"]*"[^>]*aria-labelledby="novel-reader-title"/,
    );
    expect(novelPage).toMatch(/<p className="[^"]*\bresult-content\b[^"]*">\{c\.outline\}<\/p>/);
    expect(novelPage).toContain("result-content whitespace-pre-wrap text-15");
    expect(novelPage).toContain("panel result-surface result-content space-y-3");
    expect(novelPage).toContain("panel result-surface result-structured overflow-x-auto");
  });

  it("preserves lazy chapter loading and neutral empty states", () => {
    expect(novelPage).toContain('queryKey: ["chapter", projectId, chapterId]');
    expect(novelPage).toContain("staleTime: 5 * 60_000");
    expect(novelPage).toContain("<LoadingPanel label={t.loading}");
    // 没有小说的界面现在用共享的中性 EmptyState（D-009 中性空态），而不是一个裸 panel
    // div；本条断言的重点是空态保持中性，而不是它必须用某个特定类名字符串。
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
    expect(assetCardProcessing).toMatch(/className="[^"]*result-content text-12/);
    // 结果角色跟随实际填入的媒体，编辑和操作仍属于普通控件。
    expect(productionPage).toContain(
      'production-card-media${row.imagePath ? " result-surface result-structured" : ""}',
    );
    expect(productionPage).toContain(
      'production-card-media${previewMedia.src ? " result-surface result-structured" : ""}',
    );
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
      'asset-library-preview${media.src ? " result-surface result-structured" : ""}',
    );
    expect(assetCardProcessing).toMatch(/className="[^"]*result-content text-12/);
    expect(assetsPage).toContain("<SharedMediaLightbox");
    expect(lightbox).toContain("panel result-surface result-structured");
  });

  it("marks generated canvas nodes and final inline answers", () => {
    expect(canvas).toContain("result-surface result-structured");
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
