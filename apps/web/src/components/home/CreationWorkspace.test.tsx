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
    // 20260912 geometry: full-bleed hero, 880px glass card, no lead spacer.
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

  it("keeps the active composer sticky at the bottom of the shared scrollport", () => {
    expect(cssSource).toContain(".creation-composer-dock");
    expect(cssSource).toContain("position: sticky");
    expect(cssSource).toContain("bottom: 0");
    expect(cssSource).toContain(".creation-timeline-slot");
  });

  it("stays on theme tokens only — no hex palette joins the file", () => {
    expect(cssSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
