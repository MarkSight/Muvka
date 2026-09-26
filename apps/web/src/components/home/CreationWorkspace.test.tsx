import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  CreationTimelineSlot,
  CreationWorkspace,
  type CreationWorkspaceProps,
} from "./CreationWorkspace";

/* D-001/D-002/D-011：空态/时间线切换、恢复三态、槽位渲染与几何 tripwire。
 * 20260912 重设计：空态 = Hero 标题 + 玻璃生成卡 + 20px 下方 pills。 */

const cssSource = readFileSync(new URL("./creationHome.css", import.meta.url), "utf8");

/**
 * D-010 断言作用域：先剥掉 CSS 块注释再查 hex。
 *
 * 依据（T-E05-F02-022 授权改动）：为修复 axe `color-contrast` serious，注释里
 * 被要求写明对比度证据（如 `#71717a` 3.65:1 → `--color-zinc-400` 暗 `#a1a1aa`
 * ≈6.9:1 / 浅 `#6b6b76` ≈5.3:1）。hex 出现在说明性注释里不是调色板，声明体
 * 仍然必须 100% 走主题 token —— 所以只放宽注释，不放宽声明。
 */
const cssDeclarations = cssSource.replace(/\/\*[\s\S]*?\*\//g, "");

function node(marker: string): ReactNode {
  return <p data-testid={marker}>{marker}</p>;
}

function workspaceProps(overrides: Partial<CreationWorkspaceProps> = {}): CreationWorkspaceProps {
  return {
    restorePhase: "ready",
    activeThreadId: null,
    composer: node("composer-stub"),
    scopeShelf: node("scope-shelf-stub"),
    scopeChip: node("scope-chip-stub"),
    timeline: node("timeline-stub"),
    onRetryRestore: vi.fn(),
    ...overrides,
  };
}

describe("CreationWorkspace empty state (D-001/D-011)", () => {
  it("renders the hero headline above the composer with the scope shelf below", () => {
    const html = renderToStaticMarkup(<CreationWorkspace {...workspaceProps()} />);
    expect(html).toContain('data-workspace-view="empty"');
    expect(html).toContain('class="creation-hero"');
    expect(html).toContain('class="creation-hero-title"');
    expect(html).toContain("composer-stub");
    expect(html).toContain("scope-shelf-stub");
    expect(html.indexOf("composer-stub")).toBeLessThan(html.indexOf("scope-shelf-stub"));
    // 20260912 geometry: full-bleed hero, glass card (1040px cap since 20260925),
    // no lead spacer.
    expect(html).toContain('class="creation-empty-composer-card"');
    expect(html).not.toContain("creation-workspace-empty-lead");
  });

  it("renders without a scope shelf slot when none is supplied", () => {
    const html = renderToStaticMarkup(
      <CreationWorkspace {...workspaceProps({ scopeShelf: undefined })} />,
    );
    expect(html).toContain("composer-stub");
    expect(html).not.toContain("scope-shelf-stub");
  });
});

describe("CreationWorkspace active timeline state (D-001/D-002)", () => {
  it("switches to the timeline view and docks the composer", () => {
    const html = renderToStaticMarkup(
      <CreationWorkspace {...workspaceProps({ activeThreadId: "thr_1" })} />,
    );
    expect(html).toContain('data-workspace-view="timeline"');
    expect(html).toContain("timeline-stub");
    expect(html).toContain("composer-stub");
    expect(html).toContain("scope-chip-stub");
    // The uncommitted scope shelf never appears in an active session.
    expect(html).not.toContain("scope-shelf-stub");
    expect(html).toContain('class="creation-composer-dock"');
    // The timeline state drops the hero backdrop (pure dark background).
    expect(html).not.toContain('class="creation-hero"');
  });

  it("falls back to the CreationTimelineSlot placeholder without a timeline prop", () => {
    const html = renderToStaticMarkup(
      <CreationWorkspace {...workspaceProps({ activeThreadId: "thr_1", timeline: undefined })} />,
    );
    expect(html).toContain('data-timeline-slot="true"');
    expect(html).toContain("Requests and candidates will appear here.");
  });
});

describe("CreationTimelineSlot (T-E06-F07-037 占位槽)", () => {
  it("renders children when supplied", () => {
    const html = renderToStaticMarkup(
      <CreationTimelineSlot>{node("timeline-stub")}</CreationTimelineSlot>,
    );
    expect(html).toContain("timeline-stub");
    expect(html).not.toContain("Requests and candidates will appear here.");
  });

  it("renders the i18n placeholder when empty", () => {
    const html = renderToStaticMarkup(<CreationTimelineSlot />);
    expect(html).toContain("Requests and candidates will appear here.");
  });
});

describe("CreationWorkspace restore states (props-driven 三态)", () => {
  it("renders the loading state without any workspace content", () => {
    const html = renderToStaticMarkup(
      <CreationWorkspace {...workspaceProps({ restorePhase: "loading" })} />,
    );
    expect(html).toContain('data-workspace-view="restore-loading"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("Restoring your session…");
    expect(html).not.toContain("composer-stub");
  });

  it("renders the failed state with a retry affordance", () => {
    const html = renderToStaticMarkup(
      <CreationWorkspace {...workspaceProps({ restorePhase: "failed" })} />,
    );
    expect(html).toContain('data-workspace-view="restore-failed"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("Retry restore");
    expect(html).toContain("button");
  });

  it("omits the retry affordance when no handler is wired", () => {
    const html = renderToStaticMarkup(
      <CreationWorkspace
        {...workspaceProps({ restorePhase: "failed", onRetryRestore: undefined })}
      />,
    );
    expect(html).toContain("This session could not be restored.");
    expect(html).not.toContain("Retry restore");
  });
});

describe("creationHome.css workspace geometry tripwire (D-011, 20260912)", () => {
  it("keeps the hero headline clamp and the 20px shelf gap below the card", () => {
    expect(cssSource).toMatch(/\.creation-hero-title\s*{[^}]*font-size: clamp\(/s);
    // D-003: scope pills sit 20px below the composer card.
    expect(cssSource).toContain("gap: 20px");
    // The empty view opts out of the 920px cap so the hero runs full-bleed.
    expect(cssSource).toMatch(
      /\.creation-workspace\[data-workspace-view="empty"\]\s*{[^}]*max-width: none;/s,
    );
  });

  it("pins the composer dock with sticky (2026-09-25 反馈) and never with fixed", () => {
    expect(cssSource).toContain(".creation-composer-dock");
    expect(cssSource).toMatch(/\.creation-composer-dock\s*{[^}]*}/s);
    const dockRule = cssSource.match(/\.creation-composer-dock\s*{([^}]*)}/s)?.[1] ?? "";
    // 20260925 反馈：composer 改为钉底（D-011 更新）——sticky 跟随页面滚动，
    // 时间线在后面滑过；仍然禁止 fixed（脱离文档流会遮住结果列）。
    expect(dockRule).toContain("position: sticky");
    expect(dockRule).not.toContain("position: fixed");
    expect(cssSource).toContain(".creation-timeline-slot");
  });

  it("stays on theme tokens only — no hex palette joins the file", () => {
    // T-E05-F02-022 授权改动后 hex 只允许出现在解释 axe 对比度的注释里。
    expect(cssDeclarations).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
