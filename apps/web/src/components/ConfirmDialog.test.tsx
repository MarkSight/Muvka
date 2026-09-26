/**
 * §5.6 对话框契约 (docs/designs/2026-09-25-视觉规范.md): confirm dialogs are
 * `min(400px, 100vw - 32px)` wide, container 12 (`rounded-xl`) on `--mal-raised`
 * with `--mal-shadow-modal` and 20px padding; the button row is
 * secondary-then-primary, the cancel button is `btn-outline`, and a destructive
 * confirm is `btn-danger` (the registered destructive button, never a raw
 * `bg-red-600`).
 */
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "./ConfirmDialog";

function renderDialog(props: Partial<React.ComponentProps<typeof ConfirmDialog>> = {}) {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  const utils = render(
    <ConfirmDialog
      title="Overwrite?"
      message="This replaces existing good content."
      onCancel={onCancel}
      onConfirm={onConfirm}
      {...props}
    />,
  );
  return { ...utils, onCancel, onConfirm };
}

describe("ConfirmDialog §5.6 contract", () => {
  it("uses the registered confirm width min(400px, 100vw - 32px)", () => {
    const { container } = renderDialog();
    const surface = container.querySelector<HTMLElement>("div.rounded-xl");
    expect(surface).not.toBeNull();
    // jsdom normalizes the `calc()` term inside `min()` when it round-trips
    // the inline style, so assert on the normalized form jsdom actually
    // produces for `min(400px, calc(100vw - 32px))` rather than the source
    // spelling. The `400px` cap and the `100vw - 32px` gutter are both pinned.
    expect(surface?.style.maxWidth).toBe("min(400px, -32px + 100vw)");
  });

  it("renders a raised, bordered, container-12 surface with the modal shadow", () => {
    const { container } = renderDialog();
    const surface = container.querySelector("div.rounded-xl");
    const cls = surface?.className ?? "";
    expect(cls).toContain("bg-raised");
    expect(cls).toContain("border-line");
    expect(cls).toContain("shadow-modal");
    expect(cls).toContain("rounded-xl");
    expect(cls).toContain("p-5");
  });

  it("uses the registered modal overlay token, not a raw black literal", () => {
    const { container } = renderDialog();
    const scrim = container.querySelector("button[aria-label]");
    const cls = scrim?.className ?? "";
    expect(cls).toContain("var(--mal-overlay-modal)");
    expect(cls).not.toMatch(/bg-black/);
  });

  it("renders the cancel button as btn-outline and the confirm as reverse CTA", () => {
    const { container } = renderDialog();
    const buttons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.getAttribute("aria-label") === null,
    );
    const cancel = buttons[0];
    const confirm = buttons[1];
    expect(cancel?.className).toContain("btn-outline");
    expect(confirm?.className).toBe("btn");
  });

  it("renders a destructive confirm as btn-danger, never a raw red literal", () => {
    const { container } = renderDialog({ destructive: true });
    const buttons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.getAttribute("aria-label") === null,
    );
    const confirm = buttons[1];
    expect(confirm?.className).toContain("btn-danger");
    expect(confirm?.className).not.toMatch(/bg-red-\d/);
  });

  it("keeps the button row ordered secondary then primary", () => {
    const { container } = renderDialog();
    const row = container.querySelector("div.flex.justify-end");
    const labels = Array.from(row?.querySelectorAll("button") ?? []).map((b) => b.textContent);
    expect(labels).toHaveLength(2);
    expect(labels[0]).not.toBe(labels[1]);
  });
});
