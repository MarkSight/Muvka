import type { GenerationInputRole, GenerationRecipeInput } from "@markartland/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReferenceTray, type ReferenceTrayProps } from "./ReferenceTray";

/* 20260925 缩略图条：压缩缩略图、role/序号可及文本、逐格移除、空托盘不渲染。
   20260925 图2/图3：缩略图条改为重叠牌堆 — 列表携带 cascade/fan 几何变量、
   逐牌索引、以及悬停/聚焦时上浮的细节大图标记。 */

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
    onRemove: () => {},
    ...overrides,
  };
}

describe("ReferenceTray thumbnail strip (D-002 #2 / D-014)", () => {
  it("renders nothing for an empty reference list", () => {
    const html = renderToStaticMarkup(<ReferenceTray {...trayProps()} />);
    expect(html).not.toContain('data-reference-tray="true"');
  });

  it("renders one thumbnail tile per reference in ordinal order", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray
        {...trayProps({
          inputs: [input("reference_audio", "mv_b", 1), input("first_frame", "mv_a", 0)],
        })}
      />,
    );
    expect(html).toContain('data-reference-tray="true"');
    expect((html.match(/data-reference-thumb="true"/g) ?? []).length).toBe(2);
    expect((html.match(/data-reference-role=/g) ?? []).length).toBe(2);
    // Ordinal order wins over array order.
    expect(html.indexOf("mv_a")).toBeLessThan(html.indexOf("mv_b"));
  });

  it("renders image references as compressed previews through the authorized media entry", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray {...trayProps({ inputs: [input("reference_image", "mv_x", 0)] })} />,
    );
    expect(html).toContain('src="/api/media-versions/mv_x"');
    expect(html).not.toContain("generation-composer-thumb-kind");
  });

  it("renders video and audio references as kind tiles instead of previews", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray
        {...trayProps({
          inputs: [input("reference_video", "mv_v", 0), input("reference_audio", "mv_a2", 1)],
        })}
      />,
    );
    expect((html.match(/generation-composer-thumb-kind/g) ?? []).length).toBe(2);
    expect(html).not.toContain("<img");
  });

  it("carries the role label and one-based ordinal as accessible text", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray {...trayProps({ inputs: [input("first_frame", "mv_a", 0)] })} />,
    );
    expect(html).toContain("First frame · #1");
  });

  it("shows the file-name label in the alt/title when present", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray
        {...trayProps({
          inputs: [{ ...input("reference_image", "mv_x", 0), label: "sunset.png" }],
        })}
      />,
    );
    expect(html).toContain("sunset.png");
  });

  it("falls back to the version id when the input has no label", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray {...trayProps({ inputs: [input("reference_image", "mv_x", 0)] })} />,
    );
    expect(html).toContain("mv_x");
  });

  it("offers one explicit remove affordance per tile and no reorder buttons", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray
        {...trayProps({
          inputs: [input("reference_image", "mv_a", 0), input("reference_image", "mv_b", 1)],
        })}
      />,
    );
    expect((html.match(/aria-label="Remove reference"/g) ?? []).length).toBe(2);
    expect(html).not.toContain("Move reference up");
    expect(html).not.toContain("Move reference down");
  });

  it("keeps real buttons for the whole flow (a11y, D-010)", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray {...trayProps({ inputs: [input("reference_image", "mv_a", 0)] })} />,
    );
    expect((html.match(/<button /g) ?? []).length).toBe(1);
  });

  it("carries the 图2 deck geometry: cascade/fan vars on the list, per-tile index", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray
        {...trayProps({
          inputs: [input("reference_image", "mv_a", 0), input("reference_image", "mv_b", 1)],
        })}
      />,
    );
    expect(html).toContain("--ref-cascade:1");
    expect(html).toContain("--ref-last:1");
    expect(html).toContain("--ref-fan:72px");
    expect((html.match(/--ref-i:/g) ?? []).length).toBe(2);
  });

  it("caps the deck at five visible cards: cascade and chip anchor stop at 4, fan stays 72px", () => {
    const inputs = Array.from({ length: 12 }, (_, ordinal) =>
      input("reference_image", `mv_${ordinal}`, ordinal),
    );
    const html = renderToStaticMarkup(<ReferenceTray {...trayProps({ inputs })} />);
    expect(html).toContain("--ref-cascade:4");
    // 20260925 反馈：第 6 张起整卡隐藏（CSS nth-child(n+6)），所以"最后一张
    // 可见卡"的索引封顶 4，"+"角标最多骑到第 5 张；展开只发生在可见的 5 张
    // 上，间距恒为 72px（不再随总数缩小）。
    expect(html).toContain("--ref-last:4");
    expect(html).toContain("--ref-fan:72px");
  });

  it("renders a non-interactive detail preview per tile (图3 hover lift)", () => {
    const html = renderToStaticMarkup(
      <ReferenceTray {...trayProps({ inputs: [input("reference_image", "mv_x", 0)] })} />,
    );
    expect((html.match(/data-reference-zoom="true"/g) ?? []).length).toBe(1);
    expect(html).toContain('class="generation-composer-thumb-zoom-tag"');
    // The zoom mirrors the authorized media entry for image references.
    expect((html.match(/src="\/api\/media-versions\/mv_x"/g) ?? []).length).toBe(2);
  });
});
