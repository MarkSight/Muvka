/**
 * Source guard: docs/designs/2026-09-25-视觉规范.md §13.1 (T-E01-F02-002, D-020).
 *
 * Scans apps/web/src/**\/*.{ts,tsx,css} for the ten banned patterns listed in
 * §13.1 and ratchets each file's violation count against
 * `designSystemBaseline.json`. A file's count may only go down over time
 * (down = migration progress); the baseline itself may only be *lowered*,
 * never raised (raising it would let a regression slip through silently).
 *
 * Comment handling: comments never count toward a violation. `stripComments`
 * below is a small hand-rolled scanner (no new deps) that blanks out
 * `//` line comments, `/* *\/` block comments (which also covers JSX
 * `{/* *\/}` since the braces are just ordinary code characters around an
 * ordinary block comment) and their contents, while leaving string/template
 * literal contents untouched (line numbers are preserved by replacing
 * comment characters with spaces rather than deleting them). A `//` is only
 * treated as a comment start in "code" state, i.e. not inside a string — so
 * `"https://example.com"` is never mis-detected as a comment, because the
 * scanner is inside string state when it reaches those slashes. As a second
 * safety net (covers the rare unquoted-URL case, e.g. inside a CSS
 * `url(https://...)`), `//` immediately preceded by `:` is also never
 * treated as a comment start.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Resolved with node:path (not `new URL("../", import.meta.url)`): under the
// jsdom test environment, globalThis.URL is jsdom's own implementation, and
// its relative-URL resolution of ".." against a file: base silently falls
// back to jsdom's default http://localhost document base instead of walking
// up the file path — node:path has no such ambiguity.
const APP_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = join(APP_DIR, "..");
const BASELINE_PATH = join(APP_DIR, "designSystemBaseline.json");

// ---------------------------------------------------------------------------
// File collection
// ---------------------------------------------------------------------------

const SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".css"]);
const EXCLUDED_DIR_NAMES = new Set(["__screenshots__", "node_modules", "__fixtures__", "fixtures"]);

function toPosix(p: string): string {
  return p.split("\\").join("/");
}

function collectSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIR_NAMES.has(entry.name)) continue;
      collectSourceFiles(join(dir, entry.name), out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!SCAN_EXTENSIONS.has(extname(entry.name))) continue;
    if (entry.name.endsWith(".d.ts")) continue;
    if (/\.test\./.test(entry.name)) continue;
    if (/fixtures?/i.test(entry.name)) continue;
    out.push(join(dir, entry.name));
  }
}

function listScannedFiles(): { abs: string; rel: string }[] {
  const abs: string[] = [];
  collectSourceFiles(SRC_ROOT, abs);
  return abs
    .map((f) => ({ abs: f, rel: toPosix(relative(SRC_ROOT, f)) }))
    .filter((f) => f.rel !== "app/tokens.css")
    .filter((f) => !/fixtures?\//i.test(f.rel))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Comment stripping (see file header for the heuristic)
// ---------------------------------------------------------------------------

function stripComments(src: string, isCss: boolean): string {
  let out = "";
  let state: "code" | "line" | "block" | "str" = "code";
  let strChar = "";
  const n = src.length;
  for (let i = 0; i < n; i++) {
    const c = src[i]!;
    const c2 = i + 1 < n ? src[i + 1]! : "";
    if (state === "code") {
      if (c === '"' || c === "'" || (!isCss && c === "`")) {
        state = "str";
        strChar = c;
        out += c;
        continue;
      }
      if (c === "/" && c2 === "*") {
        state = "block";
        out += "  ";
        i++;
        continue;
      }
      if (!isCss && c === "/" && c2 === "/" && src[i - 1] !== ":") {
        state = "line";
        i++;
        continue;
      }
      out += c;
      continue;
    }
    if (state === "str") {
      out += c;
      if (c === "\\" && strChar !== "`") {
        out += c2;
        i++;
        continue;
      }
      if (c === strChar) state = "code";
      continue;
    }
    if (state === "line") {
      if (c === "\n") {
        state = "code";
        out += c;
      } else {
        out += " ";
      }
      continue;
    }
    // state === "block"
    if (c === "*" && c2 === "/") {
      state = "code";
      out += "  ";
      i++;
      continue;
    }
    out += c === "\n" ? "\n" : " ";
  }
  return out;
}

// ---------------------------------------------------------------------------
// Registered rule-level exemptions (docs/designs/2026-09-25-视觉规范.md §12).
// Keep this table small and explicit — it is the only place a file may be
// excused from a specific rule. T-E04-F09-018 narrows the creationHome.css
// entry once the brand shell's remaining raw colors/shadows/motion/radius are
// migrated to registered §12 exceptions.
// ---------------------------------------------------------------------------

const RULE_EXEMPT_FILES: Record<string, Set<string>> = {
  gradient: new Set(["components/home/creationHome.css", "app/login/page.tsx"]),
  shadow: new Set(["components/home/creationHome.css"]),
  "raw-color-literal": new Set(["components/home/creationHome.css"]),
  motion: new Set(["components/home/creationHome.css"]),
  radius: new Set(["components/home/creationHome.css"]),
};

function isExempt(ruleId: string, rel: string): boolean {
  return RULE_EXEMPT_FILES[ruleId]?.has(rel) ?? false;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface Hit {
  line: number;
  snippet: string;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === "\n") line++;
  return line;
}

function scanRegexPerLine(lines: string[], re: RegExp): Hit[] {
  const hits: Hit[] = [];
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  lines.forEach((line, idx) => {
    const r = new RegExp(re.source, flags);
    for (const m of line.matchAll(r)) {
      hits.push({ line: idx + 1, snippet: (m[0] ?? "").trim().slice(0, 60) });
    }
  });
  return hits;
}

// className="…" / className='…' / className={`…`} literal buckets, used by
// rules that must look at the whole class list together (fixed leading +
// size, gradient stops that ride along a gradient class).
function classNameBuckets(text: string): { line: number; content: string }[] {
  const re = /className\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\{`((?:[^`\\]|\\.)*)`\})/g;
  const buckets: { line: number; content: string }[] = [];
  for (const m of text.matchAll(re)) {
    const content = m[1] ?? m[2] ?? m[3] ?? "";
    buckets.push({ line: lineOf(text, m.index), content });
  }
  return buckets;
}

// ---------------------------------------------------------------------------
// CSS selector-context tracker (approximate, line-granularity — good enough
// for our two exemptions: @font-face weight ranges, and the .markdown-view /
// .result-content strong rule). A selector is assumed to sit on the same
// line as its opening "{"; multi-line selectors fall back to the nearest
// enclosing block, which never happens to matter for the two css files this
// guard actually scans (globals.css, creationHome.css).
// ---------------------------------------------------------------------------

function cssContexts(lines: string[]): string[] {
  const stack: string[] = [];
  const contexts: string[] = [];
  for (const line of lines) {
    contexts.push(stack.join(" > "));
    const opens = (line.match(/\{/g) ?? []).length;
    const closes = (line.match(/\}/g) ?? []).length;
    if (opens > 0) {
      const selector = line.split("{")[0]!.trim();
      for (let k = 0; k < opens; k++) stack.push(selector || stack[stack.length - 1] || "");
    }
    for (let k = 0; k < closes; k++) stack.pop();
  }
  return contexts;
}

// ---------------------------------------------------------------------------
// Rule detectors — each returns Hit[] for one file.
// ---------------------------------------------------------------------------

const PALETTE_COLORS =
  "red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|neutral|stone";
const RAW_PALETTE_RE = new RegExp(
  `(?:^|[^\\w-])((?:[a-z][\\w-]*:)*(?:bg|text|border|ring|fill|stroke|from|via|to|outline|divide|placeholder|accent|caret|decoration|shadow)-(?:${PALETTE_COLORS})-\\d{2,3}(?:\\/\\d{1,3})?)\\b`,
  "g",
);

const HEX_COLOR_RE =
  /(?<=["'\s:([])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/g;
const NUMERIC_COLOR_FN_RE = /\b(?:rgb|rgba|hsl)\(\s*\d/g;

const ARBITRARY_TEXT_SIZE_RE = /text-\[\d/g;
const FORBIDDEN_TEXT_SCALE_RE = /\btext-(?:xl|[2-9]xl)\b/g;

const TEXT_SIZE_CLASS_RE = /\btext-(?:\d+|xs|sm|base|lg)\b/;
const FIXED_LEADING_RE = /\bleading-\[\d+px\]/;

const FONT_WEIGHT_CLASS_RE = /font-(?:bold|extrabold|black|light|thin|extralight)\b|font-\[/g;
const FONT_WEIGHT_CSS_RE = /font-weight:\s*(700|800|900|bold|bolder|[1-3]00)\b/g;

const RADIUS_ALLOWED_SIZES = new Set(["none", "lg", "xl", "full", "keycap", "mark"]);
const RADIUS_SIDES = new Set([
  "t",
  "b",
  "l",
  "r",
  "tl",
  "tr",
  "bl",
  "br",
  "s",
  "e",
  "ss",
  "se",
  "es",
  "ee",
]);
const RADIUS_CLASS_RE = /\brounded(?:-([a-z]{1,2}))?(?:-([\w[\]0-9%]+))?\b/g;
const BORDER_RADIUS_CSS_RE = /border-radius:\s*([^;]+);/g;
const BORDER_RADIUS_ALLOWED = new Set([
  "0",
  "2px",
  "4px",
  "8px",
  "12px",
  "999px",
  "9999px",
  "50%",
  "inherit",
]);

const SHADOW_CLASS_RE = /\bshadow-(?:sm|md|lg|xl|2xl|inner)\b|shadow-\[|\bshadow(?!-)\b/g;
const BOX_SHADOW_CSS_RE = /box-shadow:\s*([^;]+);/g;

const MOTION_CLASS_RE = /\btransition-all\b|\bduration-\d|\bease-\[/g;
const MOTION_TIME_LITERAL_RE = /\b\d+(?:\.\d+)?m?s\b/g;
const CUBIC_BEZIER_RE = /cubic-bezier\(/g;

const GRADIENT_CLASS_RE = /\bbg-gradient-[\w-]*/g;
const GRADIENT_STOP_RE = /\b(?:from|via|to)-[\w./[\]%-]+/g;
const GRADIENT_CSS_RE = /(?:linear|radial|conic|repeating-linear|repeating-radial)-gradient\(/g;

function detectRules(rel: string, stripped: string, isCss: boolean): Map<string, Hit[]> {
  const lines = stripped.split("\n");
  const result = new Map<string, Hit[]>();
  const add = (ruleId: string, hits: Hit[]) => {
    if (hits.length === 0) return;
    if (isExempt(ruleId, rel)) return;
    const existing = result.get(ruleId) ?? [];
    result.set(ruleId, existing.concat(hits));
  };

  // raw-palette
  add("raw-palette", scanRegexPerLine(lines, RAW_PALETTE_RE));

  // raw-color-literal
  add("raw-color-literal", scanRegexPerLine(lines, HEX_COLOR_RE));
  add("raw-color-literal", scanRegexPerLine(lines, NUMERIC_COLOR_FN_RE));

  // arbitrary-text-size / forbidden-text-scale
  add("arbitrary-text-size", scanRegexPerLine(lines, ARBITRARY_TEXT_SIZE_RE));
  add("forbidden-text-scale", scanRegexPerLine(lines, FORBIDDEN_TEXT_SCALE_RE));

  // fixed-leading-with-size (needs whole className string, not per-line)
  if (!isCss) {
    const leadingHits: Hit[] = [];
    for (const bucket of classNameBuckets(stripped)) {
      if (TEXT_SIZE_CLASS_RE.test(bucket.content) && FIXED_LEADING_RE.test(bucket.content)) {
        leadingHits.push({ line: bucket.line, snippet: bucket.content.trim().slice(0, 60) });
      }
    }
    add("fixed-leading-with-size", leadingHits);
  }

  // font-weight
  add("font-weight", scanRegexPerLine(lines, FONT_WEIGHT_CLASS_RE));
  if (isCss) {
    const contexts = cssContexts(lines);
    const weightHits: Hit[] = [];
    lines.forEach((line, idx) => {
      const re = new RegExp(FONT_WEIGHT_CSS_RE.source, "g");
      for (const _m of line.matchAll(re)) {
        const ctx = contexts[idx] ?? "";
        const exemptContext =
          ctx.includes("@font-face") ||
          (/(\.markdown-view|\.result-content)/.test(ctx) && /strong/.test(ctx));
        if (!exemptContext) {
          weightHits.push({ line: idx + 1, snippet: line.trim().slice(0, 60) });
        }
      }
    });
    add("font-weight", weightHits);
  }

  // radius
  if (!isCss) {
    const radiusHits: Hit[] = [];
    lines.forEach((line, idx) => {
      const re = new RegExp(RADIUS_CLASS_RE.source, "g");
      for (const m of line.matchAll(re)) {
        // group1 may actually be the size when there's no side (e.g. "-lg").
        const g1 = m[1];
        const g2 = m[2];
        let side: string | undefined;
        let size: string | undefined;
        if (g1 && RADIUS_SIDES.has(g1)) {
          side = g1;
          size = g2;
        } else if (g1 && !g2) {
          size = g1;
        } else if (g1 && g2) {
          // g1 didn't match a known side but a side token was present anyway
          // (e.g. "ss"/"se" already covered by RADIUS_SIDES) — treat g1 as
          // an unknown side marker and g2 as size to stay conservative.
          size = g2;
        }
        const bad = size === undefined ? true : !RADIUS_ALLOWED_SIZES.has(size);
        if (bad) {
          radiusHits.push({ line: idx + 1, snippet: m[0].trim().slice(0, 60) });
        }
      }
    });
    add("radius", radiusHits);
  } else {
    const radiusHits: Hit[] = [];
    lines.forEach((line, idx) => {
      const re = new RegExp(BORDER_RADIUS_CSS_RE.source, "g");
      for (const m of line.matchAll(re)) {
        const parts = (m[1] ?? "").trim().split(/\s+/).filter(Boolean);
        const bad = parts.length === 0 || parts.some((p) => !BORDER_RADIUS_ALLOWED.has(p));
        if (bad) radiusHits.push({ line: idx + 1, snippet: line.trim().slice(0, 60) });
      }
    });
    add("radius", radiusHits);
  }

  // shadow
  add("shadow", scanRegexPerLine(lines, SHADOW_CLASS_RE));
  if (isCss) {
    const shadowHits: Hit[] = [];
    lines.forEach((line, idx) => {
      const re = new RegExp(BOX_SHADOW_CSS_RE.source, "g");
      for (const m of line.matchAll(re)) {
        const value = (m[1] ?? "").trim();
        if (value === "none") continue;
        const stripped2 = value
          .replace(/var\(--(?:tw|mal-shadow)[^)]*\)/g, "")
          .replace(/[\s,]/g, "");
        if (stripped2.length > 0)
          shadowHits.push({ line: idx + 1, snippet: line.trim().slice(0, 60) });
      }
    });
    add("shadow", shadowHits);
  }

  // motion
  add("motion", scanRegexPerLine(lines, MOTION_CLASS_RE));
  if (isCss) {
    const motionHits: Hit[] = [];
    lines.forEach((line, idx) => {
      if (/\b(transition|animation)\b/.test(line)) {
        const re = new RegExp(MOTION_TIME_LITERAL_RE.source, "g");
        for (const _m of line.matchAll(re)) {
          // Skip matches that are actually inside a var(--motion-*) token,
          // which never contains a bare "<n>ms" literal anyway — this is a
          // defensive no-op guard, not load-bearing.
          motionHits.push({ line: idx + 1, snippet: line.trim().slice(0, 60) });
        }
      }
      const cb = new RegExp(CUBIC_BEZIER_RE.source, "g");
      for (const _m2 of line.matchAll(cb)) {
        motionHits.push({ line: idx + 1, snippet: line.trim().slice(0, 60) });
      }
    });
    add("motion", motionHits);
  }

  // gradient
  if (!isCss) {
    const gradientHits: Hit[] = [];
    for (const bucket of classNameBuckets(stripped)) {
      const hasGradient = /\bbg-gradient-/.test(bucket.content);
      const re = new RegExp(GRADIENT_CLASS_RE.source, "g");
      for (const m of bucket.content.matchAll(re)) {
        gradientHits.push({ line: bucket.line, snippet: m[0] });
      }
      if (hasGradient) {
        const stopRe = new RegExp(GRADIENT_STOP_RE.source, "g");
        for (const m2 of bucket.content.matchAll(stopRe)) {
          gradientHits.push({ line: bucket.line, snippet: m2[0] });
        }
      }
    }
    add("gradient", gradientHits);
  } else {
    add("gradient", scanRegexPerLine(lines, GRADIENT_CSS_RE));
  }

  return result;
}

// ---------------------------------------------------------------------------
// Full scan (computed once, module scope, shared by every test below)
// ---------------------------------------------------------------------------

interface FileScan {
  rel: string;
  hits: Map<string, Hit[]>;
}

function scanAll(): FileScan[] {
  const files = listScannedFiles();
  return files.map(({ abs, rel }) => {
    const raw = readFileSync(abs, "utf8");
    const isCss = extname(abs) === ".css";
    const stripped = stripComments(raw, isCss);
    return { rel, hits: detectRules(rel, stripped, isCss) };
  });
}

type BaselineShape = Record<string, Record<string, number>>;

function loadBaseline(): BaselineShape {
  try {
    const raw = readFileSync(BASELINE_PATH, "utf8");
    return JSON.parse(raw) as BaselineShape;
  } catch {
    return {};
  }
}

function currentCounts(scans: FileScan[]): BaselineShape {
  const out: BaselineShape = {};
  for (const scan of scans) {
    const ruleCounts: Record<string, number> = {};
    for (const [ruleId, hits] of scan.hits) {
      if (hits.length > 0) ruleCounts[ruleId] = hits.length;
    }
    if (Object.keys(ruleCounts).length > 0) out[scan.rel] = ruleCounts;
  }
  return out;
}

function serializeBaseline(counts: BaselineShape): string {
  const sortedFiles = Object.keys(counts).sort();
  const obj: BaselineShape = {};
  for (const file of sortedFiles) {
    const rules = counts[file]!;
    const sortedRules = Object.keys(rules).sort();
    const ruleObj: Record<string, number> = {};
    for (const rule of sortedRules) ruleObj[rule] = rules[rule]!;
    obj[file] = ruleObj;
  }
  return `${JSON.stringify(obj, null, 2)}\n`;
}

const scans = scanAll();
const counts = currentCounts(scans);
const baselineFileExisted = existsSync(BASELINE_PATH);
// `let`, not `const`: when UPDATE_DESIGN_BASELINE=1 regenerates the file, the
// ratchet-check test below (running later in the same module instance) must
// see the freshly written counts rather than whatever was on disk when this
// module first loaded.
let baseline = loadBaseline();

describe("design system discipline guard (docs/designs/2026-09-25-视觉规范.md §13.1)", () => {
  if (process.env.UPDATE_DESIGN_BASELINE === "1") {
    it("regenerates designSystemBaseline.json without allowing any count to rise", () => {
      // First-ever creation (no baseline file on disk yet) captures existing
      // debt as-is and is exempt from the no-increase rule below — there is
      // nothing to compare against. Every regeneration after that must only
      // ever lower counts (docs/designs/2026-09-25-视觉规范.md §13.1: "基线只能下调，上调视为违规").
      if (baselineFileExisted) {
        const increases: string[] = [];
        for (const [file, rules] of Object.entries(counts)) {
          for (const [rule, count] of Object.entries(rules)) {
            const previous = baseline[file]?.[rule] ?? 0;
            if (count > previous) {
              increases.push(`${file} ${rule}: ${previous} -> ${count}`);
            }
          }
        }
        if (increases.length > 0) {
          throw new Error(
            `UPDATE_DESIGN_BASELINE=1 refuses to raise the baseline. Offending file/rule counts:\n${increases.join("\n")}`,
          );
        }
      }

      const drops: string[] = [];
      for (const [file, rules] of Object.entries(baseline)) {
        for (const [rule, prevCount] of Object.entries(rules)) {
          const nowCount = counts[file]?.[rule] ?? 0;
          if (nowCount < prevCount) drops.push(`${file} ${rule}: ${prevCount} -> ${nowCount}`);
        }
      }
      if (drops.length > 0) {
        // eslint-disable-next-line no-console
        console.info(`[designSystemBaseline] ratchet lowered for:\n${drops.join("\n")}`);
      }

      writeFileSync(BASELINE_PATH, serializeBaseline(counts), "utf8");
      baseline = counts;
      expect(true).toBe(true);
    });
  }

  it("does not exceed the ratcheted baseline for any file/rule", () => {
    const offenders: string[] = [];
    for (const scan of scans) {
      for (const [ruleId, hits] of scan.hits) {
        if (hits.length === 0) continue;
        const allowed = baseline[scan.rel]?.[ruleId] ?? 0;
        if (hits.length > allowed) {
          offenders.push(`\n${scan.rel} [${ruleId}]: ${hits.length} > baseline ${allowed}`);
          for (const hit of hits) {
            offenders.push(`  ${scan.rel}:${hit.line} ${ruleId} ${hit.snippet}`);
          }
        }
      }
    }
    if (offenders.length > 0) {
      throw new Error(
        `Design system discipline violations exceed baseline:${offenders.join("\n")}`,
      );
    }
    expect(offenders).toEqual([]);
  });

  it("reports per-rule and per-directory totals for migration planning", () => {
    const perRule: Record<string, number> = {};
    const perDir: Record<string, number> = {};
    for (const scan of scans) {
      const dir = scan.rel.split("/").slice(0, 2).join("/");
      for (const [ruleId, hits] of scan.hits) {
        perRule[ruleId] = (perRule[ruleId] ?? 0) + hits.length;
        perDir[dir] = (perDir[dir] ?? 0) + hits.length;
      }
    }
    // eslint-disable-next-line no-console
    console.info("[designSystemDiscipline] per-rule totals", perRule);
    // eslint-disable-next-line no-console
    console.info("[designSystemDiscipline] per-directory totals", perDir);
    expect(scans.length).toBeGreaterThan(0);
  });
});
