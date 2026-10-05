/**
 * Agent 会话面的 token 迁移契约（T-E04-F02-011，`docs/design-rules/DESIGN.md`
 * §2.4 / §2.7 / §5.1 / §5.4）。
 *
 * 为什么用源码文本断言而不是运行时断言：本次迁移只改 className，要守的恰是「原色类已经消失」
 * 这类纯样式事实，扫源码比渲染 DOM 更直接，也与 `designSystemDiscipline.test.ts` 同一路数。
 * 守护的契约：Agent 控制台的每种状态色都走 §2.4 登记的五态 token；提案 diff 卡片消费登记的
 * `--mal-diff-*` 单例，不得出现原色调色板类（§2.7 禁止 hex/rgb 字面量、Tailwind 原色类）。
 * 来源：`docs/design-rules/DESIGN.md`；token 单一来源 `apps/web/src/app/tokens.css`。
 * 对被扫描文件（`AgentConversation.tsx`、`AgentProposalDiffCard.tsx`、`ScrollToBottomButton.tsx`）
 * 注释的限制：不得出现 Tailwind 原色类、hex/rgb 字面量、任意值字号与非法圆角档。
 *
 * 行为断言（流式、置顶、审批决策、起草）在 `AgentConversation.messageParts.test.ts`、
 * `AgentMemory.integration.test.tsx` 与 `AgentConversationLayout.test.tsx`，本文件不重复，
 * 只锁样式契约。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { AgentProposalDiffCard } from "./AgentProposalDiffCard";
import { ScrollToBottomButton } from "./ScrollToBottomButton";

afterEach(() => {
  cleanup();
});

/** 按相对本文件的路径读源码；断言按整份文本匹配，注释也算在内。 */
function source(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

/**
 * §2.7：迁移后的文件里不得残留任何 Tailwind 原色类（`text-red-400`、`bg-emerald-900`、
 * `border-amber-500` …）。`zinc`/`white`/`edge` 是 Tier-2 别名，仍然允许（§11.1）。
 */
const BANNED_PALETTE_RE =
  /(?:^|[^\w-])(?:[a-z][\w-]*:)*(?:bg|text|border|ring|fill|stroke|from|via|to|outline|divide|placeholder|accent|caret|decoration|shadow)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|neutral|stone)-\d{2,3}/g;

function paletteClassesIn(text: string): string[] {
  return [...text.matchAll(BANNED_PALETTE_RE)].map((match) => match[0].trim());
}

describe("Agent surface consumes registered §2.4 status tokens", () => {
  it("AgentConversation maps every tool/turn status colour to a status token", () => {
    const src = source("./AgentConversation.tsx");

    // 表面实际画出来的必须就是 §2.4 那套五态词汇。
    expect(src).toContain("border-status-danger-border");
    expect(src).toContain("bg-status-danger-soft");
    expect(src).toContain("text-status-danger-fg");
    expect(src).toContain("text-status-warning-fg");
    expect(src).toContain("text-status-running-fg");
    expect(src).toContain("text-status-success-fg");
    expect(src).toContain("bg-status-success-soft");
  });

  it("AgentConversation paints no Tailwind palette class at all (§2.7)", () => {
    const offenders = paletteClassesIn(source("./AgentConversation.tsx"));
    expect(offenders).toEqual([]);
  });

  it("errorCode tool chips keep their three distinct §2.4 semantics", () => {
    const src = source("./AgentConversation.tsx");

    // `unknown_tool` → warning，`invalid_tool_context` → danger，其余 → running。
    expect(src).toContain('errorCode === "unknown_tool"');
    expect(src).toContain('"border-status-warning-border text-status-warning-fg"');
    expect(src).toContain('"border-status-danger-border text-status-danger-fg"');
    expect(src).toContain('"border-status-running-border text-status-running-fg"');
    // 标记字形沿用同一套三分支。
    expect(src).toContain('"text-status-warning-fg"');
    expect(src).toContain('"text-status-running-fg"');
  });

  it("the error banner and turn status use the danger soft/fg/border triple", () => {
    const src = source("./AgentConversation.tsx");

    // §2.4：内联错误 = `-soft` 底 + 1px `-border` 边 + `-fg` 文字。
    const errorBanner = src.slice(
      src.indexOf("visibleError &&"),
      src.indexOf("visibleError &&") + 260,
    );
    expect(errorBanner).toContain("bg-status-danger-soft");
    expect(errorBanner).toContain("text-status-danger-fg");

    const turnStatus = src.slice(
      src.indexOf("function TurnStatus"),
      src.indexOf("function TurnStatus") + 900,
    );
    expect(turnStatus).toContain("border-status-danger-border");
    expect(turnStatus).toContain("text-status-danger-fg");
  });

  it("approval card keeps the awaiting status, actions follow button tiers (D-032 / D-033)", () => {
    const src = source("./AgentConversation.tsx");

    expect(src).toContain("border-status-awaiting-border");
    expect(src).toContain("bg-status-awaiting-soft");
    // 状态色不用于按钮（D-033）：批准是唯一 CTA，拒绝降为 secondary（D-032）。
    expect(src).toMatch(/data-approval-action="approve"[\s\S]*?className="btn btn-sm"/);
    expect(src).toMatch(/data-approval-action="deny"[\s\S]*?className="btn btn-secondary btn-sm"/);
    expect(src).not.toContain("border border-status-success-border bg-status-success-soft");
    // 审批动作按钮属于按钮：按 §5.1 / §5.2 用 pill 圆角。
    expect(src).not.toContain("rounded-md border border-status-success-border");
  });
});

describe("Agent surface uses the §3.2 type scale and §5.1 radius ladder", () => {
  it("AgentConversation has no arbitrary px text size and no illegal radius", () => {
    const src = source("./AgentConversation.tsx");

    expect(src.match(/text-\[\d/g) ?? []).toEqual([]);
    // `rounded`、`rounded-sm`、`rounded-md`、`rounded-2xl` 及以上都禁止。
    expect(src.match(/\brounded(?:-(?:sm|md|2xl|3xl))?(?![\w-])/g) ?? []).toEqual([]);
  });

  it("the transcript popover uses the registered menu shadow, not shadow-lg", () => {
    const src = source("./AgentConversation.tsx");

    expect(src).not.toContain("shadow-lg");
  });
});

describe("AgentProposalDiffCard consumes the registered diff tokens (§2.4)", () => {
  /** 渲染提案 diff 卡片；before/after 是占位文本，断言只看它引用的 token。 */
  function renderCard() {
    return render(
      <AgentProposalDiffCard
        before="before text"
        after="after text"
        onAccept={() => undefined}
        onReject={() => undefined}
      />,
    );
  }

  it("renders the removed and added sides with the --mal-diff-* tokens", () => {
    renderCard();

    const before = screen.getByText("before text");
    const after = screen.getByText("after text");

    for (const [node, kind] of [
      [before, "del"],
      [after, "add"],
    ] as const) {
      expect(node.style.backgroundColor).toBe(`var(--mal-diff-${kind}-bg)`);
      expect(node.style.color).toBe(`var(--mal-diff-${kind}-fg)`);
    }
  });

  it("keeps the diff card free of palette and hex colours (§2.7)", () => {
    const src = source("./AgentProposalDiffCard.tsx");

    expect(paletteClassesIn(src)).toEqual([]);
    // token 引用本身不是 hex/rgb 字面量。
    expect(src.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toEqual([]);
    expect(src.match(/\b(?:rgb|rgba|hsl)\(\s*\d/g) ?? []).toEqual([]);
  });
});

describe("ScrollToBottomButton is a compliant icon button (§5.2)", () => {
  it("exposes a localized accessible name and a visible tooltip", () => {
    render(<ScrollToBottomButton onClick={() => undefined} />);

    const button = screen.getByRole("button");
    // §5.2：图标按钮既要本地化的 `aria-label`，也要可见的 tooltip。
    expect(button).toHaveAttribute("aria-label");
    expect(button.getAttribute("aria-label")).toBeTruthy();
    expect(button).toHaveAttribute("title");
    expect(button.getAttribute("title")).toBeTruthy();
    expect(button.className).toContain("btn-ghost");
  });
});
