/**
 * D-006 (docs/designs/2026-09-25-视觉规范.md §2.4): a generation object's
 * status is rendered in exactly five semantic colors — queued (neutral) /
 * running (orange) / awaiting (teal) / succeeded (green) / failed (red) —
 * with `cancelled` and `stale` reading as a neutral tertiary treatment.
 * These assertions run against the real DOM className so a regression to a
 * raw palette literal (bg-amber-900 etc.) or to a wrong semantic group fails
 * here rather than silently shipping.
 */
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StateChip } from "./StateChip";

// The i18n provider falls back to the raw state string when no key matches,
// so StateChip renders without a provider wrapper in tests.
function chipClass(state: string): string {
  const { container } = render(<StateChip state={state} />);
  const chip = container.querySelector("span.chip");
  if (!chip) throw new Error(`no .chip rendered for state=${state}`);
  return chip.className;
}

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
    for (const state of ["cancelled", "stale", "expired", "ignored", "stopped"]) {
      const cls = chipClass(state);
      expect(cls, state).toContain("bg-chip");
      expect(cls, state).toContain("text-fg-subtle");
      expect(cls, state).not.toMatch(/status-(running|awaiting|success|warning|danger)/);
    }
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
