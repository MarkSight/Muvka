import type { CSSProperties } from "react";

/**
 * §7.2 aspect glyph: a small outer box (default 14×14) containing a
 * borders-only inner box whose long edge equals `size` and whose short edge
 * is scaled by the ratio. Placed before ratio text wherever a spec chip,
 * ratio menu item, frame badge, or project setting shows an aspect value.
 * `aria-hidden` — the ratio text next to it remains the accessible name.
 */
export interface AspectGlyphProps {
  aspect: string;
  size?: number;
  className?: string;
}

interface AspectGlyphGeometry {
  width: number;
  height: number;
  dashed: boolean;
}

const SQUARE_SCALE = 11 / 14;

function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
}

function squareGeometry(size: number, dashed: boolean): AspectGlyphGeometry {
  const side = roundHalf(size * SQUARE_SCALE);
  return { width: side, height: side, dashed };
}

/**
 * §7.2: computes the inner box for a ratio string. The long edge is `size`;
 * the short edge is `size * (short/long)` rounded to the nearest 0.5px — this
 * reproduces the spec's exact 14px table (9:16 -> 8x14, 16:9 -> 14x8,
 * 3:4 -> 10.5x14, 4:3 -> 14x10.5, 21:9 -> 14x6). A literal square ratio
 * (width === height, e.g. "1:1") is a spec exception: both edges are
 * `size * (11/14)` instead of filling the full outer box, so the square
 * glyph doesn't visually dominate the others. `adaptive` and any illegal
 * ratio (unparsable, or a non-finite/non-positive side) render the same
 * square geometry with a dashed border.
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
      {/* 2px radius, registered as "aspect-glyph" (same value as the existing
          `rounded-mark` token, but a distinct semantic registration per
          §7.2 — reuses `rounded-mark` here since this task's file scope does
          not include tailwind.config.ts). */}
      <span className="block rounded-mark" style={innerStyle} />
    </span>
  );
}
