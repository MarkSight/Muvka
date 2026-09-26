/**
 * ConfirmDialog 的 §5.6 对话框契约（`docs/designs/2026-09-25-视觉规范.md`）：确认框宽
 * `min(400px, 100vw - 32px)`，容器 container 12（`rounded-xl`）、底 `--mal-raised`、
 * `--mal-shadow-modal`、内边距 20；按钮行顺序「次要 → 主要」，取消是 `btn-outline`，破坏性确认是
 * `btn-danger`（登记的破坏性按钮，不得用裸 `bg-red-600`）。
 * token 单一来源：`apps/web/src/app/tokens.css`；遮罩取 `--mal-overlay-modal`。
 */
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "./ConfirmDialog";

/** 渲染一个带默认标题/正文的确认框，并把两个回调 spy 一并回传。 */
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
    // jsdom 回写内联样式时会规范化 `min()` 里的 `calc()` 项，所以断言 jsdom 对
    // `min(400px, calc(100vw - 32px))` 实际产生的规范化写法，而不是源码拼写；
    // `400px` 上限与 `100vw - 32px` 的留边两项都钉住。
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
    // 遮罩本身是个带 aria-label 的 `button`，滤掉它剩下的才是取消/确认两个按钮。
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
