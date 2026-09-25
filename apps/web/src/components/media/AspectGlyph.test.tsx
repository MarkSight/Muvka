import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AspectGlyph, aspectGlyphGeometry } from "./AspectGlyph";

describe("aspectGlyphGeometry (§7.2)", () => {
  it("computes the exact 14px table from the design spec", () => {
    expect(aspectGlyphGeometry("9:16")).toEqual({ width: 8, height: 14, dashed: false });
    expect(aspectGlyphGeometry("16:9")).toEqual({ width: 14, height: 8, dashed: false });
    expect(aspectGlyphGeometry("1:1")).toEqual({ width: 11, height: 11, dashed: false });
    expect(aspectGlyphGeometry("3:4")).toEqual({ width: 10.5, height: 14, dashed: false });
    expect(aspectGlyphGeometry("4:3")).toEqual({ width: 14, height: 10.5, dashed: false });
    expect(aspectGlyphGeometry("21:9")).toEqual({ width: 14, height: 6, dashed: false });
  });

  it("renders adaptive as a dashed square", () => {
    expect(aspectGlyphGeometry("adaptive")).toEqual({ width: 11, height: 11, dashed: true });
  });

  it("falls back an illegal ratio to a dashed 1:1 square", () => {
    expect(aspectGlyphGeometry("0:0")).toEqual({ width: 11, height: 11, dashed: true });
    expect(aspectGlyphGeometry("not-a-ratio")).toEqual({ width: 11, height: 11, dashed: true });
    expect(aspectGlyphGeometry("Infinity:1")).toEqual({ width: 11, height: 11, dashed: true });
  });

  it("scales proportionally with a custom size", () => {
    expect(aspectGlyphGeometry("16:9", 28)).toEqual({ width: 28, height: 16, dashed: false });
  });
});

describe("AspectGlyph", () => {
  it("renders an aria-hidden span sized to the outer box with a solid inner box", () => {
    const html = renderToStaticMarkup(<AspectGlyph aspect="9:16" />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toMatch(/width:\s*14px/);
    expect(html).toMatch(/height:\s*14px/);
    expect(html).toMatch(/width:\s*8px/);
    expect(html).not.toContain("dashed");
  });

  it("renders adaptive and illegal ratios with a dashed border", () => {
    const adaptiveHtml = renderToStaticMarkup(<AspectGlyph aspect="adaptive" />);
    const illegalHtml = renderToStaticMarkup(<AspectGlyph aspect="not-a-ratio" />);
    expect(adaptiveHtml).toContain("dashed");
    expect(illegalHtml).toContain("dashed");
  });
});
