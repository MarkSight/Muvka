/**
 * 设计系统源码守卫（`docs/design-rules/DESIGN.md` §13.1）：扫描 `apps/web/src` 下所有
 * `.ts/.tsx/.css`，按十四条禁用规则统计每个文件的违规数，与
 * `apps/web/src/app/designSystemBaseline.json` 的基线比对。
 *
 * 为什么用源码文本断言：这些违规（Tailwind 原色类、字面量色值、非法圆角与字号、`transition-all`、
 * 硬编码渐变等）都是 className 与 CSS 里的字面量，不走运行时代码路径——组件测试挂载得再多也扫不到
 * 没被渲染的分支，源码扫描一条就能覆盖整个 `src`。
 * 守护的契约：任一文件任一规则的计数不得超过基线；基线只能下调（下调 = 迁移有进展），上调会让新违规
 * 静默溜过，所以 `UPDATE_DESIGN_BASELINE=1` 重建时遇到上涨会直接抛错。
 * 基线来源：`apps/web/src/app/designSystemBaseline.json`，由本测试在 `UPDATE_DESIGN_BASELINE=1`
 * 时按「只能下调」重写；某个迁移任务把文件某规则的计数清零后，要同步下调基线。
 * 规则清单与豁免登记见规范 §13.1、§12。
 *
 * 2026-10-05 在原十条之外新增三条：`legacy-text-scale`（`text-xs/sm/base/lg`）、`legacy-alias`
 * （`zinc-*` 与 `border-edge` 兼容名）、`raw-white`（`text-white`），来源是规范 §13.1 与 D-020/D-039。
 * 它们的基线初值就是存量计数，由统一 UI 视觉规范改造 backlog 逐步迁移归零；归零前同样只降不升。
 *
 * 注释剥离：`stripComments` 是手写的小扫描器（不引新依赖），把行注释与块注释连正文一起换成空格，
 * 字符串与模板字面量里的内容不动；用空格而不是删除，是为了保住行号。只有处于「代码」状态时才把
 * `//` 当注释起点，字符串里的 `//`（例如 URL）不会误判；第二道保险是紧跟在 `:` 后的 `//` 也不当
 * 注释起点，覆盖 CSS 里 `url(...)` 这种不加引号的写法。JSX 里只放注释的花括号表达式同样会被剥掉，
 * 因为花括号只是包着块注释的普通代码字符。
 * 本文件自身不会被扫描（`*.test.*` 与 `tokens.css` 都不在收集范围内），这里的注释不会反过来触发规则。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 路径用 node:path 解析，不用 `new URL("../", import.meta.url)`：在 jsdom 测试环境里
// globalThis.URL 是 jsdom 自己的实现，它把 ".." 相对 file: 基址解析时会悄悄退回 jsdom 默认的
// http://localhost 文档基址，而不是往上层目录走；node:path 没有这种歧义。
const APP_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = join(APP_DIR, "..");
const BASELINE_PATH = join(APP_DIR, "designSystemBaseline.json");

// ── 文件收集 ───────────────────────────────────────────────────────────────────

const SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".css"]);
const EXCLUDED_DIR_NAMES = new Set(["__screenshots__", "node_modules", "__fixtures__", "fixtures"]);

/** Windows 下 `relative` 给的是反斜杠，统一成正斜杠：基线键与命中输出都用它。 */
function toPosix(p: string): string {
  return p.split("\\").join("/");
}

/** 递归收集待扫文件：只收三种扩展名，测试文件、`.d.ts` 与夹具不扫。 */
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

/**
 * 返回排好序的待扫文件（绝对路径 + 相对 `apps/web/src` 的 POSIX 路径）。
 * `tokens.css` 显式排除：它的主题块由 `themeTokens.test.ts` 单独守，见规范 §13.1 的扫描范围。
 */
function listScannedFiles(): { abs: string; rel: string }[] {
  const abs: string[] = [];
  collectSourceFiles(SRC_ROOT, abs);
  return abs
    .map((f) => ({ abs: f, rel: toPosix(relative(SRC_ROOT, f)) }))
    .filter((f) => f.rel !== "app/tokens.css")
    .filter((f) => !/fixtures?\//i.test(f.rel))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

// ── 注释剥离（启发式见文件头） ──────────────────────────────────────────────────────────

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
    // 走到这里 state 只剩 "block"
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

// ── 登记的规则级豁免（规范 §13.1、§12） ─────────────────────────────────────────────────
// 这张表要小、要显式：文件被某条规则赦免，只能写在这里。
//
// creationHome.css 的条目后来收窄过：整文件的 `radius`/`shadow`/`raw-color-literal`/`motion`
// 豁免取消，只剩（a）整份内容都是品牌面的文件，或（b）选择器区间豁免——区间里点名
// §12 允许保留字面量的那条品牌规则。落在这些选择器之外的同类字面量一律算违规。

/** 整文件豁免：只有整份内容都是品牌面的文件才登记在这里。 */
const RULE_EXEMPT_FILES: Record<string, Set<string>> = {
  gradient: new Set(["components/home/creationHome.css", "app/login/page.tsx"]),
  // middleware.ts 的试用期结束页是无样式表的内联 HTML，加载不到 @font-face 与 token，
  // 只能写字面 `system-ui`（docs/design-rules/DESIGN.md §13.3 裁决表）。
  "raw-font-family": new Set(["middleware.ts"]),
};

/**
 * `components/home/creationHome.css`（创作首页，protected 品牌面）的 §12 选择器区间豁免。
 * 每条登记「规则 → 选择器」，只有该选择器的声明块里才允许出现这条规则本来会判违规的字面量；
 * 命中行落在这些块之外仍然算违规，所以在文件其它位置新加渐变/阴影/字面量/动效照样会失败。
 *
 * 规范锚点（§12 创作首页允许的例外）：
 *  - 品牌三色 · Hero 径向渐变背景与网格纹理 · Hero 标题渐变字与一次性光扫
 *  - composer 玻璃卡（backdrop-filter 28px、渐变 1px 描边、0 24px 64px 阴影）
 *  - 分段控件渐变拇指 · 提交按钮品牌色
 */
const CSS_SELECTOR_EXEMPTIONS: Record<string, string[]> = {
  gradient: [
    // Hero 径向渐变背景与网格纹理（§12）
    ".creation-hero",
    ".creation-hero::before",
    ".creation-hero::after",
    // Hero 标题渐变字与一次性光扫（§12）
    ".creation-hero-title",
    // composer 玻璃卡：渐变底 + 渐变 1px 描边（§12）
    ".creation-empty-composer-card",
    ".creation-composer-dock-card",
    ".creation-empty-composer-card::before",
    ".creation-composer-dock-card::before",
    // 分段控件渐变拇指（§12）
    ".gc-modality-thumb",
    // 提交按钮品牌色（§12）
    ".generation-composer-submit",
    ".gc-submit-glow",
  ],
  shadow: [
    // composer 玻璃卡 0 24px 64px 阴影（§12）
    ".creation-empty-composer-card",
    ".creation-composer-dock-card",
    ".creation-empty-composer-card:focus-within",
    ".creation-composer-dock-card:focus-within",
    // 20260925 反馈参考甲板（冻结 104px 槽位）：分层投影是甲板立体感的
    // 登记品牌外观，静止/悬停/放大三档 alpha 均有意逐级递进，
    // --mal-shadow-* 三档 token 覆盖不了这个梯度（§12 创作首页品牌面）。
    ".generation-composer-upload-box",
    ".generation-composer-upload-chip",
    ".generation-composer-thumb",
    ".generation-composer-references .generation-composer-thumb:focus-within",
    ".generation-composer-thumb-zoom",
    // 角标计数芯片的品牌色冲突描边环（登记品牌色 ring，非装饰阴影）。
    '.generation-composer-chip[data-conflict="true"].generation-composer-chip-count',
    // Hero eyebrow 品牌色状态点光晕（Hero 品牌外观的一部分）
    ".creation-hero-eyebrow::before",
    // 分段控件渐变拇指 + 提交按钮品牌色的品牌光晕
    ".gc-modality-thumb",
    ".generation-composer-submit",
    ".generation-composer-submit:hover",
    // 品牌色/状态色的焦环与光晕：这些是登记语义色或品牌色的 ring，
    // 不是 §6.3 禁止的 `shadow-*` 装饰阴影。
    '.gc-routes[data-conflict="true"]',
    '.gc-stepper[data-conflict="true"]',
    '.gc-route[aria-checked="true"]',
    "button.gc-pill:hover",
    '.gc-status-dot[data-availability="connected"]',
    ".gc-range::-webkit-slider-thumb",
    '.gc-choice[aria-checked="true"]',
    ".gc-slot-button:hover:not(:disabled)",
    ".creation-scope-card-selected",
  ],
  "raw-color-literal": [
    // mask-composite 技法需要的纯黑遮罩层（非调色板色，无法 token 化：
    // `rgb(0 0 0)` 在此是 alpha 通道选择器，不是可见颜色）
    ".creation-hero::before",
    ".creation-empty-composer-card",
    ".creation-composer-dock-card",
    ".creation-empty-composer-card::before",
    ".creation-composer-dock-card::before",
    ".gc-ideas",
    ".gc-submit-glow",
    // 20260925 参考甲板的分层投影色（同 shadow 规则的登记条目：
    // 阴影色 alpha 有意逐级递进，--mal-media-scrim 单档表达不了）。
    ".generation-composer-upload-box",
    ".generation-composer-upload-chip",
    ".generation-composer-thumb",
    ".generation-composer-references .generation-composer-thumb:focus-within",
    ".generation-composer-thumb-zoom",
  ],
  motion: [
    // Hero 背景极光 + §12 登记的 Hero 标题一次性光扫
    ".creation-hero::after",
    ".creation-hero-title",
    // §12 登记的提交按钮品牌色高光滑动
    ".generation-composer-submit",
    // 品牌色微星爆（一次性的、挂在品牌 accent 上的动效）
    ".gc-spark",
    ".gc-spark:nth-child(odd)",
  ],
  radius: [
    // 玻璃卡 26px 圆角随玻璃卡一起保留（§12 composer 玻璃卡登记外观）
    ".creation-empty-composer-card",
    ".creation-composer-dock-card",
  ],
};

/**
 * 按规则算出区间豁免覆盖的 [起始行, 结束行] 列表。行粒度：按选择器（可以是逗号列表中的一员）
 * 匹配到它的声明块，一直读到闭合花括号。
 */
function exemptLineRanges(
  ruleId: string,
  rel: string,
  lines: string[],
): { start: number; end: number }[] {
  const selectors =
    rel === "components/home/creationHome.css"
      ? CSS_SELECTOR_EXEMPTIONS[ruleId]
      : rel === "app/studio.css" && ruleId === "gradient"
        ? [".studio-atmosphere::before"]
        : undefined;
  if (!selectors || selectors.length === 0) return [];
  const ranges: { start: number; end: number }[] = [];
  for (const selector of selectors) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // 选择器可能是逗号列表里的一员，列表还可能跨行，所以把若干行拼成小窗口再匹配。
    const re = new RegExp(
      `(?:^|[{}])\\s*(?:[^{},]*,\\s*)*${escaped}\\s*(?:\\s*,\\s*[^{},]+)*\\{`,
      "m",
    );
    for (let i = 0; i < lines.length; i++) {
      const window = lines.slice(i, Math.min(i + 6, lines.length)).join(" ");
      const m = re.exec(window);
      if (!m) continue;
      // 确认匹配确实从第 i 行开始（而不是窗口里更靠后的行）。
      const beforeOnLine = lines[i]!;
      const firstPart = m[0].split(",")[0]!.trim();
      const head = firstPart.split("{")[0]!.trim();
      if (head.length > 0 && !beforeOnLine.includes(head.split(",")[0]!.trim())) continue;
      const start = i + 1;
      let end = start;
      let closeSeen = false;
      for (let j = i; j < lines.length; j++) {
        if (lines[j]!.includes("}")) {
          end = j + 1;
          closeSeen = true;
          break;
        }
      }
      if (!closeSeen) end = Math.min(i + 1, lines.length);
      ranges.push({ start, end });
    }
  }
  return ranges;
}

function isExempt(ruleId: string, rel: string): boolean {
  return RULE_EXEMPT_FILES[ruleId]?.has(rel) ?? false;
}

/**
 * 导出这些内部函数只为让单元测试直接钉住 §12 收窄后的行为：creationHome.css 的整文件
 * `gradient`/`shadow`/`raw-color-literal`/`motion`/`radius` 豁免已换成选择器区间，用例要证明
 * 写在登记品牌规则之外的字面量仍然失败——这样收窄就不会悄悄退化成一张全文件豁免。
 */
const __testing = {
  RULE_EXEMPT_FILES,
  CSS_SELECTOR_EXEMPTIONS,
  exemptLineRanges,
  isExempt,
  detectRawFontFamily,
};

// ── 共用助手 ───────────────────────────────────────────────────────────────────

interface Hit {
  /** 1 起始的行号，报错输出按它定位。 */
  line: number;
  snippet: string;
}

/** 由字符下标算 1 起始行号（`className` 桶只给下标，报错要给行号）。 */
function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === "\n") line++;
  return line;
}

/** 逐行跑同一个正则；每行新建实例，`lastIndex` 不会在行间残留，也不会跨行误匹配。 */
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

// 把 className 的三种写法（双引号、单引号、模板串）取成整串类名。有些规则必须一次看完整串
// 类名，而不是逐行看：定长前导要跟同串里的字号一起判，渐变色标要跟同串的渐变类一起判。
function classNameBuckets(text: string): { line: number; content: string }[] {
  const re = /className\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\{`((?:[^`\\]|\\.)*)`\})/g;
  const buckets: { line: number; content: string }[] = [];
  for (const m of text.matchAll(re)) {
    const content = m[1] ?? m[2] ?? m[3] ?? "";
    buckets.push({ line: lineOf(text, m.index), content });
  }
  return buckets;
}

// ── CSS 选择器上下文跟踪（近似实现，行粒度） ─────────────────────────────────────────────────
// 够用就行，它只服务两处豁免：`@font-face` 里的字重区间，以及 `.markdown-view` /
// `.result-content` 的 strong 规则。假定选择器与它的开括号在同一行；跨行选择器会退化成最近一层
// 外层块的名字——本守卫实际扫的两个 CSS 文件（globals.css、creationHome.css）都不受影响。

/** 逐行给出所在的块路径（用 " > " 连接）；进入含 `{` 的行时先把该行选择器压栈。 */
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

// ── 规则探测器：每个函数返回一个文件的命中列表 ──────────────────────────────────────────────────

const FONT_FAMILY_DECL_RE = /font-family\s*:/g;
const FONT_FAMILY_ALLOWED_VALUE_RE = /^(?:var\(\s*--font-|inherit\b)/;

/**
 * raw-font-family：`font-family:` 的值必须以 `var(--font-` 或 `inherit` 开头（字族只经 token 引用，
 * 见设计 D-047）。豁免两类声明：`@font-face` 块内的 `font-family`（那是在定义字族名），以及
 * `--font-*:` 变量定义（含多行定义的续行，一直到分号为止）。入参是已剥注释的文本行。
 */
function detectRawFontFamily(lines: string[], isCss: boolean): Hit[] {
  const contexts = isCss ? cssContexts(lines) : [];
  const hits: Hit[] = [];
  let inTokenDefinition = false;
  lines.forEach((line, idx) => {
    const wasInDefinition = inTokenDefinition;
    if (wasInDefinition || /^\s*--font-[\w-]*\s*:/.test(line)) {
      // 定义行与它的续行：分号出现之前一直处于定义内。
      inTokenDefinition = !line.includes(";");
      return;
    }
    if (isCss && (contexts[idx] ?? "").includes("@font-face")) return;
    for (const m of line.matchAll(new RegExp(FONT_FAMILY_DECL_RE.source, "g"))) {
      const value = line.slice((m.index ?? 0) + m[0].length).trimStart();
      // 值在下一行（`font-family:` 后换行）时取不到值，保守地算违规。
      if (FONT_FAMILY_ALLOWED_VALUE_RE.test(value)) continue;
      hits.push({ line: idx + 1, snippet: line.trim().slice(0, 60) });
    }
  });
  return hits;
}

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

// 2026-10-05 新增三条（§13.1）：旧字号档、Tier-2 兼容别名、裸 text-white；存量由改造 backlog 归零。
const LEGACY_TEXT_SCALE_RE = /\btext-(?:xs|sm|base|lg)\b/g;
const LEGACY_ALIAS_RE =
  /\b(?:text|bg|border|ring|divide|placeholder|outline)-zinc-\d+\b|\bborder-edge\b/g;
const RAW_WHITE_RE = /\btext-white\b/g;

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

// 导出这个分类器只为让单元测试直接钉住圆角 token 矩阵。`rounded-full` 是规范规定
// 的 pill 值（§5.1），但第一个可选组被限制在 2 个字符，所以 "full"（4 字符）只可能落进第二个组
// ——那个组本来是给「侧边 + 尺寸」形态用的。把分类器暴露出来，用例就不必依赖全仓扫描：分组
// 判错的回归会在这里直接报出来，而不是让每个文件的圆角计数悄悄变大。
function radiusSizeIsViolation(token: string): boolean {
  const re = new RegExp(RADIUS_CLASS_RE.source, "g");
  const m = re.exec(token);
  if (!m) return false;
  const g1 = m[1];
  const g2 = m[2];
  if (g1 && RADIUS_SIDES.has(g1)) {
    // 侧边 + 尺寸，如 "rounded-tl-lg"
    return !RADIUS_ALLOWED_SIZES.has(g2 ?? "");
  }
  if (g1 && !g2) {
    // 裸尺寸，如 "rounded-lg"：{1,2} 的上限保证它一定落在这一组。
    return !RADIUS_ALLOWED_SIZES.has(g1);
  }
  if (g1 && g2) {
    // g1 不是已知侧边，但确实带了侧边形态（例如 "ss"/"se" 已在 RADIUS_SIDES 里）：
    // 按保守处理，把 g1 当未知侧边标记、g2 当尺寸。
    return !RADIUS_ALLOWED_SIZES.has(g2);
  }
  if (g2) {
    // 没有 g1：尺寸 token 比 {1,2} 上限长，只可能被第二个组捕获。`rounded-full`
    // / `rounded-keycap` / `rounded-mark` / `rounded-none` / `rounded-2xl` 都是这个形态。
    // 把它当尺寸处理——正是这一点让规范规定的 pill（§5.1）不被误报——而
    // `rounded-2xl` 与 `rounded-[…]` 仍然过不了下面的允许名单。
    return !RADIUS_ALLOWED_SIZES.has(g2);
  }
  // 裸 "rounded" 没有后缀：一律违规（§5.1）。
  return true;
}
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

/**
 * 对一个已剥注释的文件跑全部十四条规则，返回「规则 id → 命中列表」。
 *
 * 豁免都在这里统一处理：整文件豁免直接丢弃该规则的全部命中；CSS 的选择器区间豁免只丢落在登记
 * 品牌规则声明块内的命中（豁免区间按规则缓存，同一文件的多次 add 不重复算）。
 */
function detectRules(rel: string, stripped: string, isCss: boolean): Map<string, Hit[]> {
  const lines = stripped.split("\n");
  const result = new Map<string, Hit[]>();
  const rangeCache = new Map<string, { start: number; end: number }[]>();
  const add = (ruleId: string, hits: Hit[]) => {
    if (hits.length === 0) return;
    if (isExempt(ruleId, rel)) return;
    // §12 的选择器区间豁免：只丢掉落在登记品牌规则声明块里的命中。
    let kept = hits;
    if (isCss) {
      let ranges = rangeCache.get(ruleId);
      if (!ranges) {
        ranges = exemptLineRanges(ruleId, rel, lines);
        rangeCache.set(ruleId, ranges);
      }
      if (ranges.length > 0) {
        kept = hits.filter((hit) => !ranges.some((r) => hit.line >= r.start && hit.line <= r.end));
      }
    }
    if (kept.length === 0) return;
    const existing = result.get(ruleId) ?? [];
    result.set(ruleId, existing.concat(kept));
  };

  // raw-palette：Tailwind 原色类
  add("raw-palette", scanRegexPerLine(lines, RAW_PALETTE_RE));

  // raw-color-literal：hex 字面量与 rgb/hsl 数字写法各扫一遍
  add("raw-color-literal", scanRegexPerLine(lines, HEX_COLOR_RE));
  add("raw-color-literal", scanRegexPerLine(lines, NUMERIC_COLOR_FN_RE));

  // arbitrary-text-size 与 forbidden-text-scale：任意字号、白名单外的字号档
  add("arbitrary-text-size", scanRegexPerLine(lines, ARBITRARY_TEXT_SIZE_RE));
  add("forbidden-text-scale", scanRegexPerLine(lines, FORBIDDEN_TEXT_SCALE_RE));

  // fixed-leading-with-size：要整串类名才能判（固定行高与字号必须出现在同一串里）
  if (!isCss) {
    const leadingHits: Hit[] = [];
    for (const bucket of classNameBuckets(stripped)) {
      if (TEXT_SIZE_CLASS_RE.test(bucket.content) && FIXED_LEADING_RE.test(bucket.content)) {
        leadingHits.push({ line: bucket.line, snippet: bucket.content.trim().slice(0, 60) });
      }
    }
    add("fixed-leading-with-size", leadingHits);
  }

  // font-weight：类名与 CSS 两条；CSS 侧按选择器上下文放行 `@font-face` 的字重区间
  // 与 `.markdown-view` / `.result-content` 里的 strong 规则（§13.1 登记的豁免）。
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

  // radius：类名侧与 CSS 侧判定不同（类名走 token 允许名单，CSS 只认那几个像素值）
  if (!isCss) {
    const radiusHits: Hit[] = [];
    lines.forEach((line, idx) => {
      const re = new RegExp(RADIUS_CLASS_RE.source, "g");
      for (const m of line.matchAll(re)) {
        // 只有这一个判定入口：扫描结果与单元测试钉住的分类器是同一个函数
        // （见上面的 `radiusSizeIsViolation`）。
        if (radiusSizeIsViolation(m[0])) {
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

  // shadow：类名侧与 CSS 侧分开。类名检测对 CSS 没有意义——它会把 `box-shadow`
  // 里的 `shadow` 也匹配上，纯误报。
  if (!isCss) {
    add("shadow", scanRegexPerLine(lines, SHADOW_CLASS_RE));
  } else {
    const shadowHits: Hit[] = [];
    lines.forEach((line, idx) => {
      const re = new RegExp(BOX_SHADOW_CSS_RE.source, "g");
      for (const m of line.matchAll(re)) {
        const value = (m[1] ?? "").trim();
        if (value === "none") continue;
        // §6.3：阴影必须落到登记的 token 上。`--mal-shadow-*` 是登记阴影；status/media
        // 那几个 token 在焦点环、光晕与遮罩底里是合法的非阴影颜色，一并放行。
        const stripped2 = value
          .replace(/var\(--(?:tw|mal-shadow)[^)]*\)/g, "")
          .replace(/var\(--mal-(?:status|media|overlay)[^)]*\)/g, "")
          .replace(/[\s,]/g, "");
        if (stripped2.length > 0)
          shadowHits.push({ line: idx + 1, snippet: line.trim().slice(0, 60) });
      }
    });
    add("shadow", shadowHits);
  }

  // motion：类名侧再加上 CSS 里的字面时长与 cubic-bezier
  add("motion", scanRegexPerLine(lines, MOTION_CLASS_RE));
  if (isCss) {
    const motionHits: Hit[] = [];
    lines.forEach((line, idx) => {
      if (/\b(transition|animation)\b/.test(line)) {
        const re = new RegExp(MOTION_TIME_LITERAL_RE.source, "g");
        for (const _m of line.matchAll(re)) {
          // 命中一律计入：`var(--motion-*)` 里本来也不会出现裸的 "<n>ms" 字面量，
          // 这里是防御性写法，不承担判定职责。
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

  // gradient：类名侧在同一串类名里连带记渐变色的 from/via/to 色标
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

  // legacy-text-scale：CSS 里 `.markdown-view` / `.result-content` 块内的 Markdown 规则不计
  // （复用上面 font-weight 同一套选择器上下文）；其余位置按字面命中计。
  const legacyScaleHits = scanRegexPerLine(lines, LEGACY_TEXT_SCALE_RE);
  if (isCss) {
    const contexts = cssContexts(lines);
    add(
      "legacy-text-scale",
      legacyScaleHits.filter(
        (hit) => !/(\.markdown-view|\.result-content)/.test(contexts[hit.line - 1] ?? ""),
      ),
    );
  } else {
    add("legacy-text-scale", legacyScaleHits);
  }

  // legacy-alias 与 raw-white：纯字面命中，按文件计数，没有块级豁免。
  add("legacy-alias", scanRegexPerLine(lines, LEGACY_ALIAS_RE));
  add("raw-white", scanRegexPerLine(lines, RAW_WHITE_RE));

  // raw-font-family：字族只能经 `var(--font-*)` 引用
  add("raw-font-family", detectRawFontFamily(lines, isCss));

  return result;
}

// ── 全量扫描：模块级算一次，下面所有用例共用 ───────────────────────────────────────────────────

interface FileScan {
  /** 相对 `apps/web/src` 的 POSIX 路径，直接用作基线 JSON 的键。 */
  rel: string;
  /** 规则 id → 命中列表；没有命中的规则不出现。 */
  hits: Map<string, Hit[]>;
}

/** 扫一遍全部目标文件：读盘、剥注释、跑规则，结果在模块加载时算好。 */
function scanAll(): FileScan[] {
  const files = listScannedFiles();
  return files.map(({ abs, rel }) => {
    const raw = readFileSync(abs, "utf8");
    const isCss = extname(abs) === ".css";
    const stripped = stripComments(raw, isCss);
    return { rel, hits: detectRules(rel, stripped, isCss) };
  });
}

/** 基线 JSON 的形状：文件相对路径 → 规则 id → 条数。 */
type BaselineShape = Record<string, Record<string, number>>;

/** 读基线；文件缺失或内容坏掉时返回空对象（等于所有文件基线为 0，首次建立基线前就是这样）。 */
function loadBaseline(): BaselineShape {
  try {
    const raw = readFileSync(BASELINE_PATH, "utf8");
    return JSON.parse(raw) as BaselineShape;
  } catch {
    return {};
  }
}

/** 把扫描结果折成基线形状：只保留计数大于 0 的项，0 不写进基线。 */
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

/** 按文件、规则键排序后序列化：同一份计数每次生成的文件字节一致，重跑不会产生无意义的 diff。 */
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

/**
 * 一次性「首次建立基线」登记：新增规则第一次落基线时存量计数就是初值，没有旧值可比，
 * 所以把规则 id 临时登记在这里，让 `UPDATE_DESIGN_BASELINE=1` 放行它的「上涨」。
 * 建好基线后立刻清空这个集合——常态下它为空，十四条规则都只降不升；
 * 2026-10-05 三条新规则已播种完毕，集合已清空。
 */
const SEEDING_RULE_IDS = new Set<string>();

const scans = scanAll();
const counts = currentCounts(scans);
const baselineFileExisted = existsSync(BASELINE_PATH);
// 这里用 `let` 而不是 `const`：`UPDATE_DESIGN_BASELINE=1` 重写文件后，同一个模块实例里
// 后面跑的棘轮用例必须看到刚写好的计数，而不是本模块加载时磁盘上的旧值。
let baseline = loadBaseline();

describe("design system discipline guard (docs/design-rules/DESIGN.md §13.1)", () => {
  if (process.env.UPDATE_DESIGN_BASELINE === "1") {
    it("regenerates designSystemBaseline.json without allowing any count to rise", () => {
      // 首次生成（磁盘上还没有基线文件）时按现状记下存量债，不受下面的「不得上涨」约束——
      // 没有可比的对象。之后的每次重建都只能下调（`docs/design-rules/DESIGN.md` §13.1：
      // 基线只能下调，上调视为违规）。
      if (baselineFileExisted) {
        const increases: string[] = [];
        for (const [file, rules] of Object.entries(counts)) {
          for (const [rule, count] of Object.entries(rules)) {
            const previous = baseline[file]?.[rule] ?? 0;
            if (SEEDING_RULE_IDS.has(rule)) continue;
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

  // 圆角规则不得误报规范规定的 pill 值。§5.1 要求按钮/tab/输入框/chip/badge 一律用
  // `rounded-full`（9999px），只禁 `rounded`、`rounded-sm`、`rounded-md`、`rounded-2xl` 及以上
  // 与任意值。第一个可选组的 `{1,2}` 上限让 `rounded-full` 解析成 g1=undefined、g2="full"，
  // 所以分类器必须退回到 g2 当尺寸。
  it("classifies radius tokens per docs/design-rules/DESIGN.md §5.1", () => {
    const allowed = [
      "rounded-full",
      "rounded-xl",
      "rounded-lg",
      "rounded-none",
      // §5.1 登记形状（keycap 4px，mark 给行内标记用）。
      "rounded-keycap",
      "rounded-mark",
      // 带侧边的写法必须仍然解析到末尾的尺寸 token。
      "rounded-t-full",
      "rounded-tl-lg",
      "rounded-b-xl",
      "rounded-s-full",
      "rounded-e-lg",
    ];
    const forbidden = [
      "rounded",
      "rounded-sm",
      "rounded-md",
      "rounded-2xl",
      "rounded-3xl",
      "rounded-[7px]",
      "rounded-[2px]",
      "rounded-[var(--radius)]",
      // 带侧边的任意值/禁用值同样必须被挡住。
      "rounded-tr-md",
      "rounded-b-[3px]",
    ];

    const wronglyFlagged = allowed.filter((token) => radiusSizeIsViolation(token));
    const wronglyAllowed = forbidden.filter((token) => !radiusSizeIsViolation(token));

    expect({ wronglyFlagged, wronglyAllowed }).toEqual({ wronglyFlagged: [], wronglyAllowed: [] });
  });

  it("raw-font-family counts only font-family values that bypass the --font-* tokens", () => {
    const count = (lines: string[], isCss = true) =>
      __testing.detectRawFontFamily(lines, isCss).length;
    // 违规：字面字族、system-ui、值换行。
    expect(count(["a { font-family: Arial; }"])).toBe(1);
    expect(count(['a { font-family:"Inter", sans-serif; }'])).toBe(1);
    expect(count(["a { font-family: system-ui; }"])).toBe(1);
    expect(count(['<p style="font-family:system-ui">'], false)).toBe(1);
    expect(count(["a {", "  font-family:", "    Arial;", "}"])).toBe(1);
    // 放行：经 token 引用、继承。
    expect(count(["a { font-family: var(--font-ui); }"])).toBe(0);
    expect(count(["a { font-family: inherit; }"])).toBe(0);
    // 放行：@font-face 块内定义字族名，块外同样的写法仍违规。
    const face = ["@font-face {", '  font-family: "MAL Inter";', "}"];
    expect(count(face)).toBe(0);
    expect(count([...face, "a { font-family: Arial; }"])).toBe(1);
    // 放行：--font-* 变量定义，含多行续行；定义结束后的违规照常计数。
    expect(count(['  --font-ui: "MAL Inter", sans-serif;'])).toBe(0);
    const multi = ["  --font-family-x:", '    "MAL Inter",', "    sans-serif;"];
    expect(count(multi)).toBe(0);
    expect(count([...multi, "  font-family: Arial;"])).toBe(1);
    // middleware.ts 整文件豁免已登记。
    expect(__testing.isExempt("raw-font-family", "middleware.ts")).toBe(true);
  });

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

  // 创作首页品牌面在 §12 里标为 `protected`。迁移把它的整文件
  // gradient/shadow/raw-color-literal/motion/radius 豁免换成了选择器区间；这两个用例从两个方向
  // 钉住契约：登记的品牌规则继续被赦免，落在它们之外的字面量照样失败。
  describe("§12 scoped brand exemptions for the protected creation-home surface", () => {
    const REL = "components/home/creationHome.css";
    const NARROWED = ["shadow", "raw-color-literal", "motion", "radius"] as const;

    it("no longer excuses the whole file for the four narrowed rules", () => {
      for (const rule of NARROWED) {
        expect(__testing.isExempt(rule, REL)).toBe(false);
        expect(__testing.RULE_EXEMPT_FILES[rule]?.has(REL) ?? false).toBe(false);
      }
      // `gradient` 仍是整文件豁免：§12 列了好几条带渐变的品牌规则
      // （Hero 背景、玻璃卡 1px 描边、渐变拇指、提交按钮）。
      expect(__testing.isExempt("gradient", REL)).toBe(true);
      // 区间豁免必须真的存在，否则这几条规则不是被收窄而是静默失效了。
      for (const rule of NARROWED) {
        expect(__testing.CSS_SELECTOR_EXEMPTIONS[rule]?.length ?? 0).toBeGreaterThan(0);
      }
    });

    it("excuses a registered brand rule but not a rule outside it", () => {
      const lines = [
        "/* header */",
        ".creation-hero-title {", // 1 — §12 Hero 标题渐变字与光扫
        "  background: linear-gradient(100deg, red, blue);",
        "  animation: sweep 9s linear infinite;",
        "}",
        ".some-other-panel {", // 5 — 不在 §12 登记表内
        "  animation: drift 9s linear infinite;",
        "}",
      ];
      const motionRanges = __testing.exemptLineRanges("motion", REL, lines);
      expect(motionRanges.length).toBeGreaterThan(0);
      const excused = (line: number) => motionRanges.some((r) => line >= r.start && line <= r.end);
      // 品牌规则里的动画被赦免……
      expect(excused(4)).toBe(true);
      // ……未登记选择器里同样的字面量不被赦免。
      expect(excused(7)).toBe(false);
      // 换个文件不会继承创作首页的豁免。
      expect(
        __testing.exemptLineRanges("motion", "components/canvas/CanvasCard.tsx", lines),
      ).toEqual([]);
    });
  });
});
