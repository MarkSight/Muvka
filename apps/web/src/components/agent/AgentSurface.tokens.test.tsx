/**
 * Agent conversation surface — token migration contract
 * (T-E04-F02-011, docs/designs/2026-09-25-视觉规范.md §2.4 / §2.7 / §5.1 / §5.4).
 *
 * The agent console is the message/tool/diff surface: every status colour it
 * paints must resolve through the registered §2.4 five-state tokens, and the
 * proposal diff card must consume the registered `--mal-diff-*` singleton
 * rather than a raw palette colour (§2.7 bans hex/rgb literals and Tailwind
 * palette classes).
 *
 * Behavioural assertions (streaming, pinning, approval decisions, drafting)
 * live in AgentConversation.messageParts.test.ts, AgentMemory.integration.test.tsx
 * and AgentConversationLayout.test.tsx and are deliberately NOT repeated here —
 * this file locks the *styling* contract only.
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

function source(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

/**
 * §2.7: no Tailwind palette class (text-red-400, bg-emerald-900, border-amber-500 …)
 * may survive in a migrated file. `zinc`/`white`/`edge` are Tier-2 aliases and
 * stay allowed (§11.1).
 */
const BANNED_PALETTE_RE =
  /(?:^|[^\w-])(?:[a-z][\w-]*:)*(?:bg|text|border|ring|fill|stroke|from|via|to|outline|divide|placeholder|accent|caret|decoration|shadow)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|neutral|stone)-\d{2,3}/g;

function paletteClassesIn(text: string): string[] {
  return [...text.matchAll(BANNED_PALETTE_RE)].map((match) => match[0].trim());
}

describe("Agent surface consumes registered §2.4 status tokens", () => {
  it("AgentConversation maps every tool/turn status colour to a status token", () => {
    const src = source("./AgentConversation.tsx");

    // The five-state vocabulary (§2.4) must be what the surface actually paints.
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

    // unknown_tool → warning, invalid_tool_context → danger, everything else → running.
    expect(src).toContain('errorCode === "unknown_tool"');
    expect(src).toContain('"border-status-warning-border text-status-warning-fg"');
    expect(src).toContain('"border-status-danger-border text-status-danger-fg"');
    expect(src).toContain('"border-status-running-border text-status-running-fg"');
    // The marker glyph keeps the same three-way split.
    expect(src).toContain('"text-status-warning-fg"');
    expect(src).toContain('"text-status-running-fg"');
  });

  it("the error banner and turn status use the danger soft/fg/border triple", () => {
    const src = source("./AgentConversation.tsx");

    // §2.4: inline error = `-soft` background + 1px `-border` + `-fg` text.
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

  it("approval actions are status-styled, not palette-styled", () => {
    const src = source("./AgentConversation.tsx");

    expect(src).toContain("border-status-awaiting-border");
    expect(src).toContain("bg-status-awaiting-soft");
    expect(src).toContain("border-status-success-border");
    expect(src).toContain("border-status-danger-border");
    // Approval action buttons are buttons: pill radius per §5.1/§5.2.
    expect(src).not.toContain("rounded-md border border-status-success-border");
  });
});

describe("Agent surface uses the §3.2 type scale and §5.1 radius ladder", () => {
  it("AgentConversation has no arbitrary px text size and no illegal radius", () => {
    const src = source("./AgentConversation.tsx");

    expect(src.match(/text-\[\d/g) ?? []).toEqual([]);
    // `rounded`, `rounded-sm`, `rounded-md`, `rounded-2xl`+ are all forbidden.
    expect(src.match(/\brounded(?:-(?:sm|md|2xl|3xl))?(?![\w-])/g) ?? []).toEqual([]);
  });

  it("the transcript popover uses the registered menu shadow, not shadow-lg", () => {
    const src = source("./AgentConversation.tsx");

    expect(src).not.toContain("shadow-lg");
  });
});

describe("AgentProposalDiffCard consumes the registered diff tokens (§2.4)", () => {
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
    // The token reference itself is not a hex/rgb literal.
    expect(src.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toEqual([]);
    expect(src.match(/\b(?:rgb|rgba|hsl)\(\s*\d/g) ?? []).toEqual([]);
  });
});

describe("ScrollToBottomButton is a compliant icon button (§5.2)", () => {
  it("exposes a localized accessible name and a visible tooltip", () => {
    render(<ScrollToBottomButton onClick={() => undefined} />);

    const button = screen.getByRole("button");
    // §5.2: an icon button needs BOTH a localized aria-label and a visible tooltip.
    expect(button).toHaveAttribute("aria-label");
    expect(button.getAttribute("aria-label")).toBeTruthy();
    expect(button).toHaveAttribute("title");
    expect(button.getAttribute("title")).toBeTruthy();
    expect(button.className).toContain("btn-ghost");
  });
});
