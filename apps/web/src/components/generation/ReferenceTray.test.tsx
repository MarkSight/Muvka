import type { GenerationInputRole, GenerationRecipeInput } from "@markartland/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReferenceTray, type ReferenceTrayProps } from "./ReferenceTray";

/* D-014：role 标签、ordinal 序号、上下移禁用边界、移除、空托盘不渲染。 */

function input(
  role: GenerationInputRole,
  mediaVersionId: string,
  ordinal: number,
): GenerationRecipeInput {
  return { mediaVersionId, role, ordinal, frozenHash: `hash_${mediaVersionId}` };
}

function trayProps(overrides: Partial<ReferenceTrayProps> = {}): ReferenceTrayProps {
  return {
    inputs: [],
    onMove: () => {},
    onRemove: () => {},
    ...overrides,
  };
}

describe("ReferenceTray (D-002 #2 / D-014)", () => {
  it("renders nothing for an empty reference list", () => {
    const html = renderToStaticMarkup(<ReferenceTray {...trayProps()} />);
    expect(html).not.toContain('data-reference-tray="true"');
  });

  it("lists references with role labels and one-based ordinals in ordinal order", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray
        {...trayProps({
          inputs: [input("reference_audio", "mv_b", 1), input("first_frame", "mv_a", 0)],
        })}
      />,
    );
    expect(html).toContain('data-reference-tray="true"');
    expect((html.match(/data-reference-role=/g) ?? []).length).toBe(2);
    expect(html).toContain("First frame · #1");
    expect(html).toContain("Reference audio · #2");
    // Ordinal order wins over array order.
    expect(html.indexOf("mv_a")).toBeLessThan(html.indexOf("mv_b"));
  });

  it("falls back to the version id when the input has no label", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray {...trayProps({ inputs: [input("reference_image", "mv_x", 0)] })} />,
    );
    expect(html).toContain("mv_x");
  });

  it("shows the label when present", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray
        {...trayProps({
          inputs: [{ ...input("reference_image", "mv_x", 0), label: "sunset.png" }],
        })}
      />,
    );
    expect(html).toContain("sunset.png");
  });

  it("disables move-up on the first row and move-down on the last row only", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray
        {...trayProps({
          inputs: [input("reference_image", "mv_a", 0), input("reference_image", "mv_b", 1)],
        })}
      />,
    );
    // Two rows → two up buttons, two down buttons; exactly one disabled each.
    expect((html.match(/aria-label="Move reference up"/g) ?? []).length).toBe(2);
    expect((html.match(/aria-label="Move reference down"/g) ?? []).length).toBe(2);
    expect((html.match(/aria-label="Move reference up" disabled/g) ?? []).length).toBe(1);
    expect((html.match(/aria-label="Move reference down" disabled/g) ?? []).length).toBe(1);
  });

  it("offers one explicit remove affordance per row", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray
        {...trayProps({
          inputs: [input("reference_image", "mv_a", 0), input("reference_image", "mv_b", 1)],
        })}
      />,
    );
    expect((html.match(/aria-label="Remove reference"/g) ?? []).length).toBe(2);
  });

  it("keeps real buttons for the whole flow (a11y, D-010)", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray {...trayProps({ inputs: [input("reference_image", "mv_a", 0)] })} />,
    );
    expect((html.match(/<button /g) ?? []).length).toBe(3);
  });
});
