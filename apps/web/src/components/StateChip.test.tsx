/**
 * D-006（`docs/design-rules/DESIGN.md` §2.4）：生成对象的状态只有五态语义色——
 * queued（中性）/ running（橙）/ awaiting（青）/ succeeded（绿）/ failed（红）——`cancelled` 与
 * `stale` 按中性三级处理。断言打在真实 DOM 的 className 上，退回原色调色板字面量（`bg-amber-900`
 * 之类）或落错语义组都会在这里失败，而不是悄悄上线。
 * token 单一来源：`apps/web/src/app/tokens.css`。
 */
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { STATE_GROUPS, StateChip } from "./StateChip";

// 没有匹配 key 时 i18n provider 回退到原始状态字符串，StateChip 在测试里不用包 provider。
/** 取 chip 类名；没有匹配到 `.chip` 直接抛错，免得把渲染失败当成类名不符。 */
function chipClass(state: string): string {
  const { container } = render(<StateChip state={state} />);
  const chip = container.querySelector("span.chip");
  if (!chip) throw new Error(`no .chip rendered for state=${state}`);
  return chip.className;
}

/** 取状态点类名：chip 内的第一个 `span` 就是那个 8px 圆点。 */
function dotClass(state: string): string {
  const { container } = render(<StateChip state={state} />);
  const chip = container.querySelector("span.chip");
  const dot = chip?.querySelector("span");
  if (!dot) throw new Error(`no status dot rendered for state=${state}`);
  return dot.className;
}

describe("StateChip D-006 five-state mapping", () => {
  it("maps the five canonical states onto their registered semantic tokens", () => {
    expect(chipClass("queued")).toContain("bg-chip");
    expect(chipClass("queued")).toContain("text-fg-subtle");

    expect(chipClass("generating")).toContain("bg-status-running-soft");
    expect(chipClass("generating")).toContain("text-status-running-fg");

    expect(chipClass("waiting")).toContain("bg-status-awaiting-soft");
    expect(chipClass("waiting")).toContain("text-status-awaiting-fg");

    expect(chipClass("succeeded")).toContain("bg-status-success-soft");
    expect(chipClass("succeeded")).toContain("text-status-success-fg");

    expect(chipClass("failed")).toContain("bg-status-danger-soft");
    expect(chipClass("failed")).toContain("text-status-danger-fg");
  });

  it("renders cancelled/stale as the neutral tertiary treatment, not their own color", () => {
    for (const state of ["cancelled", "stale", "expired", "ignored", "stopped", "interrupted"]) {
      const cls = chipClass(state);
      expect(cls, state).toContain("bg-chip");
      expect(cls, state).toContain("text-fg-subtle");
      expect(cls, state).not.toMatch(/status-(running|awaiting|success|warning|danger)/);
    }
  });

  it("explicitly registers interrupted in STATE_GROUPS", () => {
    expect(STATE_GROUPS.interrupted).toBe("neutral");
  });

  it("uses the solid status token for the 8px dot while the chip body stays soft", () => {
    expect(dotClass("succeeded")).toContain("bg-status-success");
    expect(dotClass("succeeded")).toContain("rounded-full");
    expect(dotClass("failed")).toContain("bg-status-danger");
    expect(dotClass("generating")).toContain("bg-status-running");
    expect(dotClass("queued")).toContain("bg-fg-subtle");
  });

  it("never emits a raw Tailwind palette literal in the chip or dot", () => {
    const RAW =
      /\b(?:bg|text|border|ring)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|neutral|stone)-\d{2,3}\b/;
    for (const state of [
      "idle",
      "pending",
      "queued",
      "generating",
      "running",
      "succeeded",
      "failed",
      "cancelled",
      "remote_pending",
      "abandoned_pending",
      "expired",
      "completed",
      "completed_with_failures",
      "stopping",
      "stopped",
      "blocked",
      "waiting",
      "approved",
    ]) {
      expect(chipClass(state), state).not.toMatch(RAW);
      expect(dotClass(state), state).not.toMatch(RAW);
    }
  });

  it("keeps the unknown-state fallback neutral", () => {
    expect(chipClass("some_unmapped_state")).toContain("bg-chip");
    expect(chipClass("some_unmapped_state")).toContain("text-fg-subtle");
  });
});
