/**
 * 画幅示意框：规格 chip、比例菜单项、画框角标、项目设置里显示比例值时，在比例文字前放的小框图（§7.2）。
 *
 * owner：本文件是指示框几何与渲染的唯一 owner，`ComposerPopover` 的 `AspectGlyphMark` 只是转发；
 * 比例文字与它的 i18n 由调用方负责，本组件不渲染文字。
 * 数据：`aspect` 由调用方传入（目录或模型能力里的比例字符串），组件不查目录、不发请求。
 * 状态：纯展示，没有 loading/empty/error；`adaptive` 与非法比例渲染虚线方框，其余按比例实线。
 * 响应式：内部没有断点分支，也不读 `window.innerWidth`；尺寸全部来自 `size`，由调用方按场景选。
 * 动画：无常驻动画与过渡，因此不需要 `prefers-reduced-motion` 分支。
 *
 * 14px 尺寸表由 `AspectGlyph.test.tsx` 逐值断言。
 */
import type { CSSProperties } from "react";

/** §7.2 比例示意框的入参。 */
export interface AspectGlyphProps {
  /** 比例字符串，如 `"9:16"`；`"adaptive"` 与非法值渲染虚线方框，不抛错。 */
  aspect: string;
  /** 外接方盒边长，单位 px；默认 14（§7.2 的尺寸表按 14 标定）。 */
  size?: number;
  /** 透传到外层方盒；现有调用方都不传它，定位（如 `data-aspect-glyph`）由调用方在外层 `<span>` 上做。 */
  className?: string;
}

/** `aspectGlyphGeometry` 的结果：内层边框盒的尺寸与边框样式。 */
interface AspectGlyphGeometry {
  /** 内层盒宽，单位 px；量化到 0.5px，可能是半像素。 */
  width: number;
  /** 内层盒高，单位 px；量化到 0.5px，可能是半像素。 */
  height: number;
  /** true 画虚线（`adaptive` 与非法比例），false 画实线。 */
  dashed: boolean;
}

/** §7.2 的 1:1 特例：14 方盒内取 11×11，所以方形按 11/14 缩放，不占满外盒。 */
const SQUARE_SCALE = 11 / 14;

/** 量化到最近的 0.5px——§7.2 表的短边以半像素出现（如 3:4 → 10.5）。 */
function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
}

/** 方形框的共用路径：1:1、`adaptive` 与非法比例都落到这里，只有 `dashed` 不同。 */
function squareGeometry(size: number, dashed: boolean): AspectGlyphGeometry {
  const side = roundHalf(size * SQUARE_SCALE);
  return { width: side, height: side, dashed };
}

/**
 * §7.2：算出比例字符串对应的内层边框盒。长边取 `size`，短边取 `size * (短/长)` 并量化到最近的
 * 0.5px——由此复现规范里 14px 的精确表（9:16 → 8×14，16:9 → 14×8，3:4 → 10.5×14，
 * 4:3 → 14×10.5，21:9 → 14×6）。字面相等的比例（`width === height`，如 `"1:1"`）是规范特例：
 * 两边都取 `size * (11/14)`，不占满外盒，免得方形框比其他比例显得大。`adaptive` 与非法比例
 * （解析不出，或边长非有限、非正）渲染同样的方框，只是改成虚线。
 */
export function aspectGlyphGeometry(aspect: string, size = 14): AspectGlyphGeometry {
  if (aspect === "adaptive") {
    return squareGeometry(size, true);
  }

  const parts = aspect.split(":");
  const rawWidth = parts.length === 2 ? Number(parts[0]) : Number.NaN;
  const rawHeight = parts.length === 2 ? Number(parts[1]) : Number.NaN;
  const legal =
    Number.isFinite(rawWidth) && Number.isFinite(rawHeight) && rawWidth > 0 && rawHeight > 0;

  if (!legal) {
    return squareGeometry(size, true);
  }

  if (rawWidth === rawHeight) {
    return squareGeometry(size, false);
  }

  if (rawWidth > rawHeight) {
    return { width: size, height: roundHalf((size * rawHeight) / rawWidth), dashed: false };
  }
  return { width: roundHalf((size * rawWidth) / rawHeight), height: size, dashed: false };
}

/**
 * 渲染一个画幅示意框：外层方盒固定 `size`×`size`，内层边框盒按 `aspect` 比例。
 *
 * 接受任意字符串：`adaptive` 与非法比例都渲染虚线方框，不抛错。组件自身 `aria-hidden`，
 * 可访问名要由调用方在旁边的比例文字里提供。
 */
export function AspectGlyph({ aspect, size = 14, className }: AspectGlyphProps) {
  const geometry = aspectGlyphGeometry(aspect, size);

  const outerStyle: CSSProperties = {
    display: "inline-flex",
    flex: "0 0 auto",
    width: size,
    height: size,
    alignItems: "center",
    justifyContent: "center",
  };

  const innerStyle: CSSProperties = {
    width: geometry.width,
    height: geometry.height,
    borderWidth: "1.5px",
    borderStyle: geometry.dashed ? "dashed" : "solid",
    borderColor: "currentColor",
    boxSizing: "border-box",
  };

  return (
    <span aria-hidden="true" className={className} style={outerStyle}>
      {/* 圆角 2px，登记名是 `aspect-glyph`：数值与既有 `rounded-mark` 相同，按 §7.2 却是另一条语义登记；
          本任务的改动范围不含 tailwind.config.ts，这里先复用 `rounded-mark`。 */}
      <span className="block rounded-mark" style={innerStyle} />
    </span>
  );
}
