/**
 * Theme token guard: docs/designs/2026-09-25-视觉规范.md §11.4, §13.1 (T-E01-F02-002, D-019/D-020).
 *
 * A hand-rolled, intentionally simple CSS parser (no new deps): tokens.css is
 * a small, hand-authored file with three top-level blocks (`:root, .dark,
 * [data-theme="mal-dark"]`, `.light, [data-theme="mal-light"]`, and a bare
 * `:root` for theme-invariant Tier-3 singletons), so "split by selector,
 * regex out `--name: value;` declarations" is sufficient — a full CSS AST
 * parser would be overkill for a single authored file.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const tokensCss = readFileSync(fileURLToPath(new URL("./tokens.css", import.meta.url)), "utf8");
const globalsCss = readFileSync(fileURLToPath(new URL("./globals.css", import.meta.url)), "utf8");

function stripCssComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

interface Block {
  selectors: string;
  vars: Map<string, string>;
}

function parseBlocks(css: string): Block[] {
  const clean = stripCssComments(css);
  const blocks: Block[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of clean.matchAll(re)) {
    const selectors = m[1]!.trim();
    const body = m[2]!;
    const vars = new Map<string, string>();
    const declRe = /--([\w-]+):\s*([^;]+);/g;
    for (const d of body.matchAll(declRe)) {
      vars.set(d[1]!, d[2]!.trim());
    }
    blocks.push({ selectors, vars });
  }
  return blocks;
}

const blocks = parseBlocks(tokensCss);
const darkBlock = blocks.find((b) => b.selectors.includes("mal-dark"));
const lightBlock = blocks.find((b) => b.selectors.includes("mal-light"));
const invariantBlock = blocks.find((b) => b.selectors.trim() === ":root");

// ---------------------------------------------------------------------------
// WCAG relative luminance + contrast ratio, and CIELAB L* for the ΔL checks.
// Both share the same sRGB -> linear step (D65 white point throughout).
// ---------------------------------------------------------------------------

function srgbToLinear(c8: number): number {
  const c = c8 / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

// CIELAB L* (D65), used only for the hover/chip ΔL "distinguishable layer"
// check — not a contrast metric, just a perceptual-lightness delta.
function labL([r, g, b]: [number, number, number]): number {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);
  const y = 0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl; // Y (D65, Yn = 1)
  const fy = y > 0.008856 ? Math.cbrt(y) : (903.3 * y + 16) / 116;
  return 116 * fy - 16;
}

function parseTriplet(value: string): [number, number, number] | null {
  const m = value.trim().match(/^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

// ---------------------------------------------------------------------------
// Tier-1 slot set (§2.1–2.3), stored as bare names without the "mal-" prefix.
// ---------------------------------------------------------------------------

const TIER1_TRIPLET_SLOTS = [
  "surface",
  "panel",
  "raised",
  "hover",
  "hover-on-panel",
  "chip",
  "border",
  "border-strong",
  "text-heading",
  "text-primary",
  "text-secondary",
  "text-tertiary",
  "text-placeholder",
  "text-disabled",
  "cta-bg",
  "cta-fg",
  "cta-hover",
  "cta-pressed",
  "accent",
  "accent-fg",
];
const TIER1_NON_TRIPLET_SLOTS = ["accent-soft", "focus-ring"];
const TIER1_SLOTS = [...TIER1_TRIPLET_SLOTS, ...TIER1_NON_TRIPLET_SLOTS];

// Tier-3 names that must be theme-invariant (§11.1, §13.1): status solids
// (not the per-theme -fg exceptions documented in tokens.css), destructive,
// media-*, overlay-lightbox, motion-*, and the numeric text-<n> scale (no
// "mal-" prefix, distinct from the Tier-1 --mal-text-* slots above).
const INVARIANT_PATTERNS: RegExp[] = [
  /^mal-status-(?:running|awaiting|success|warning|danger)$/,
  /^mal-status-destructive(?:-fg|-hover)?$/,
  /^mal-media-/,
  /^mal-overlay-lightbox$/,
  /^motion-/,
  /^text-\d+$/,
];

describe("theme token guard (docs/designs/2026-09-25-视觉规范.md §11.4)", () => {
  it("finds the mal-dark and mal-light theme blocks in tokens.css", () => {
    expect(darkBlock, "mal-dark block not found").toBeTruthy();
    expect(lightBlock, "mal-light block not found").toBeTruthy();
  });

  it("defines the full Tier-1 slot set in both themes", () => {
    const missingDark = TIER1_SLOTS.filter((slot) => !darkBlock?.vars.has(`mal-${slot}`));
    const missingLight = TIER1_SLOTS.filter((slot) => !lightBlock?.vars.has(`mal-${slot}`));
    expect(missingDark, `mal-dark missing: ${missingDark.join(", ")}`).toEqual([]);
    expect(missingLight, `mal-light missing: ${missingLight.join(", ")}`).toEqual([]);
  });

  it("stores every Tier-1 triplet slot as a valid 0-255 R G B triplet", () => {
    const bad: string[] = [];
    for (const theme of [
      { name: "mal-dark", block: darkBlock },
      { name: "mal-light", block: lightBlock },
    ]) {
      for (const slot of TIER1_TRIPLET_SLOTS) {
        const raw = theme.block?.vars.get(`mal-${slot}`);
        if (raw === undefined) continue; // reported by the previous test
        const triplet = parseTriplet(raw);
        if (!triplet || triplet.some((c) => c < 0 || c > 255)) {
          bad.push(`${theme.name} --mal-${slot}: "${raw}"`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("never lets a theme block override a theme-invariant Tier-3 name", () => {
    const offenders: string[] = [];
    for (const theme of [
      { name: "mal-dark", block: darkBlock },
      { name: "mal-light", block: lightBlock },
    ]) {
      if (!theme.block) continue;
      for (const name of theme.block.vars.keys()) {
        if (INVARIANT_PATTERNS.some((re) => re.test(name))) {
          offenders.push(`${theme.name} --${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the theme-invariant Tier-3 names in the shared :root block", () => {
    expect(invariantBlock, "shared :root block not found").toBeTruthy();
    const sample = [
      "mal-status-running",
      "mal-status-danger",
      "mal-media-letterbox",
      "motion-fast",
      "text-14",
    ];
    for (const name of sample) {
      expect(invariantBlock?.vars.has(name), `:root missing --${name}`).toBe(true);
    }
  });

  describe("contrast (WCAG relative luminance)", () => {
    for (const theme of [
      { name: "mal-dark", block: darkBlock },
      { name: "mal-light", block: lightBlock },
    ]) {
      const surface = theme.block ? parseTriplet(theme.block.vars.get("mal-surface") ?? "") : null;
      const panel = theme.block ? parseTriplet(theme.block.vars.get("mal-panel") ?? "") : null;
      const textPrimary = theme.block
        ? parseTriplet(theme.block.vars.get("mal-text-primary") ?? "")
        : null;
      const textSecondary = theme.block
        ? parseTriplet(theme.block.vars.get("mal-text-secondary") ?? "")
        : null;
      const textTertiary = theme.block
        ? parseTriplet(theme.block.vars.get("mal-text-tertiary") ?? "")
        : null;

      it(`${theme.name}: text-primary >= 7:1 against surface and panel`, () => {
        expect(surface && textPrimary).toBeTruthy();
        expect(panel && textPrimary).toBeTruthy();
        if (surface && textPrimary)
          expect(contrastRatio(surface, textPrimary)).toBeGreaterThanOrEqual(7);
        if (panel && textPrimary)
          expect(contrastRatio(panel, textPrimary)).toBeGreaterThanOrEqual(7);
      });

      it(`${theme.name}: text-secondary >= 4.5:1 against surface and panel`, () => {
        if (surface && textSecondary)
          expect(contrastRatio(surface, textSecondary)).toBeGreaterThanOrEqual(4.5);
        if (panel && textSecondary)
          expect(contrastRatio(panel, textSecondary)).toBeGreaterThanOrEqual(4.5);
      });

      it(`${theme.name}: text-tertiary >= 4.5:1 against surface and panel`, () => {
        if (surface && textTertiary)
          expect(contrastRatio(surface, textTertiary)).toBeGreaterThanOrEqual(4.5);
        if (panel && textTertiary)
          expect(contrastRatio(panel, textTertiary)).toBeGreaterThanOrEqual(4.5);
      });
    }
  });

  describe("layer distinguishability (CIELAB L* delta)", () => {
    for (const theme of [
      { name: "mal-dark", block: darkBlock },
      { name: "mal-light", block: lightBlock },
    ]) {
      it(`${theme.name}: hover is >= 3% L* away from surface`, () => {
        const surface = theme.block
          ? parseTriplet(theme.block.vars.get("mal-surface") ?? "")
          : null;
        const hover = theme.block ? parseTriplet(theme.block.vars.get("mal-hover") ?? "") : null;
        expect(surface && hover).toBeTruthy();
        if (surface && hover) {
          expect(Math.abs(labL(hover) - labL(surface))).toBeGreaterThanOrEqual(3);
        }
      });

      it(`${theme.name}: chip is >= 4% L* away from panel`, () => {
        const panel = theme.block ? parseTriplet(theme.block.vars.get("mal-panel") ?? "") : null;
        const chip = theme.block ? parseTriplet(theme.block.vars.get("mal-chip") ?? "") : null;
        expect(panel && chip).toBeTruthy();
        if (panel && chip) {
          expect(Math.abs(labL(chip) - labL(panel))).toBeGreaterThanOrEqual(4);
        }
      });
    }
  });

  describe("Tier-2 aliases (globals.css) reference --mal-*", () => {
    const clean = stripCssComments(globalsCss);
    const aliasRe = /--color-(surface|panel|edge|accent|zinc-\d+):\s*([^;]+);/g;
    const aliases: { name: string; value: string }[] = [];
    for (const m of clean.matchAll(aliasRe)) {
      aliases.push({ name: m[1]!, value: m[2]!.trim() });
    }

    it("finds the expected Tier-2 alias declarations", () => {
      const names = new Set(aliases.map((a) => a.name));
      for (const expected of ["surface", "panel", "edge", "accent", "zinc-100", "zinc-400"]) {
        expect(names.has(expected), `--color-${expected} not found in globals.css`).toBe(true);
      }
    });

    it("every alias except --color-zinc-300 (literal, defined in tokens.css) resolves via var(--mal-*)", () => {
      const offenders = aliases
        .filter((a) => a.name !== "zinc-300")
        .filter((a) => !a.value.startsWith("var(--mal-"))
        .map((a) => `--color-${a.name}: ${a.value}`);
      expect(offenders).toEqual([]);
    });
  });
});
