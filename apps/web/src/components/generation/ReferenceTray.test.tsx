import type { GenerationInputRole, GenerationRecipeInput } from "@markartland/shared";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReferenceTray, type ReferenceTrayProps } from "./ReferenceTray";

/* 20260925 缩略图条：压缩缩略图、role/序号可及文本、逐格移除、空托盘不渲染。
   20260925 图2/图3：缩略图条改为重叠牌堆 — 列表携带 cascade/fan 几何变量、
   逐牌索引、以及悬停/聚焦时上浮的细节大图标记。
   20261004 反馈：停靠在时间线列顶时上方放不下详情预览 → 悬停/聚焦时量出
   `--ref-zoom-shift` 把预览钳回可视区；滚动中重算。 */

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
    // ordinal 顺序优先于数组顺序。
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
    // 20260925 反馈：第 6 张起整卡隐藏（CSS nth-child(n+6)），所以「最后一张
    // 可见卡」的索引封顶 4，「+」角标最多骑到第 5 张；展开只发生在可见的 5 张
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
    // 详情大图与牌面走同一个授权媒体入口（图片参考会出现两次同一个 URL）。
    expect((html.match(/src="\/api\/media-versions\/mv_x"/g) ?? []).length).toBe(2);
  });
});

/*
 * 20261004 反馈：composer 停靠在时间线列顶（`.creation-center` 滚动容器）时，向上浮出的
 * 详情预览会溢出滚动原点、被容器上缘裁掉且无法滚动露出。托盘在悬停/聚焦时测量牌面上方
 * 的可用空间，不足就把预览沿 `--ref-zoom-shift` 下压。jsdom 没有布局，几何全部 mock：
 * fixture 容器（带 `data-zoom-clip-fixture`）充当 top=100 的裁剪边界，其余元素返回
 * 可调的牌面 top。预览几何 = 176px 见方 + 10px 间隙（与组件内 ZOOM_SIZE/ZOOM_GAP 同步）。
 */
describe("ReferenceTray hover zoom clamping (20261004 反馈)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  let thumbTop: number;

  function renderTrayUnderClipFixture(thumbTopValue: number): ReturnType<typeof render> {
    thumbTop = thumbTopValue;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const top = this.hasAttribute("data-zoom-clip-fixture") ? 100 : thumbTop;
      return { top } as unknown as DOMRect;
    });
    vi.spyOn(window, "getComputedStyle").mockImplementation(((node: Element) =>
      node.hasAttribute("data-zoom-clip-fixture")
        ? { overflowY: "auto" }
        : { overflowY: "visible" }) as unknown as typeof window.getComputedStyle);
    return render(
      <div data-zoom-clip-fixture="true">
        <ReferenceTray {...trayProps({ inputs: [input("reference_image", "mv_x", 0)] })} />
      </div>,
    );
  }

  function thumbOf(container: HTMLElement): HTMLElement {
    const li = container.querySelector<HTMLElement>('[data-reference-thumb="true"]');
    if (!li) throw new Error("reference tile not rendered");
    return li;
  }

  it("shifts the zoom down when the scroll container's top edge clips the space above the tile", () => {
    // 牌面 top=250：预览上缘 250-10-176=64 越过裁剪边界 100 → 下移 36px 压回可视区。
    const li = thumbOf(renderTrayUnderClipFixture(250).container);
    fireEvent.pointerOver(li);
    expect(li.style.getPropertyValue("--ref-zoom-shift")).toBe("36px");
  });

  it("keeps the designed above-tile placement (shift 0) when the space above is enough", () => {
    // 牌面 top=500：预览上缘 500-10-176=314 在所有边界之下，设计稿观感不变。
    const li = thumbOf(renderTrayUnderClipFixture(500).container);
    fireEvent.pointerOver(li);
    expect(li.style.getPropertyValue("--ref-zoom-shift")).toBe("0px");
  });

  it("clamps on keyboard focus too (focus-within reveals the same zoom)", () => {
    const li = thumbOf(renderTrayUnderClipFixture(250).container);
    const removeButton = li.querySelector("button");
    if (!removeButton) throw new Error("remove button not rendered");
    fireEvent.focus(removeButton);
    expect(li.style.getPropertyValue("--ref-zoom-shift")).toBe("36px");
  });

  it("recomputes the shift while the column scrolls under a held hover", () => {
    const li = thumbOf(renderTrayUnderClipFixture(250).container);
    fireEvent.pointerOver(li);
    expect(li.style.getPropertyValue("--ref-zoom-shift")).toBe("36px");
    thumbTop = 500; // 列滚动后牌面远离上缘 → 不再需要钳制。
    fireEvent.scroll(document);
    expect(li.style.getPropertyValue("--ref-zoom-shift")).toBe("0px");
  });
});
