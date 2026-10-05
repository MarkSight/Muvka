/**
 * 全局排版体系的 tripwire（扫描 `globals.css`）。
 *
 * 为什么读源码而不是渲染：字体族、`@font-face` 与 token 变量都在样式表里，jsdom 既
 * 不加载字体也不解析层叠，源文本断言才能证明「字体本地自持、节奏没有被放宽」。
 * 守护的契约：三套本地字体族（MAL Inter / MAL Noto Serif SC / MAL JetBrains Mono）
 * 都带 `font-display: swap` 且只引本地 `/fonts/*.woff2`；角色 token（`--font-ui` /
 * `--font-content` / `--font-mono`）齐备；紧凑全局行高不得放宽（不得出现
 * `line-height: 1.7;`）；内容、表格与浮层的排版钩子保留。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");
const manifest = JSON.parse(
  readFileSync(new URL("../../../../scripts/fonts/manifest.json", import.meta.url), "utf8"),
) as { fonts: { output: string; unicodeRange: string }[] };

const fontFaces = css.match(/(?:\/\*[^*]*\*\/\s*)?@font-face\s*\{[^}]*\}/g) ?? [];
const token = (name: string) => css.match(new RegExp(`${name}:\s*([^;]+);`))?.[1] ?? "";

describe("global typography system", () => {
  it("loads local OpenHanako-inspired font families", () => {
    expect(css).toContain('font-family: "MAL Inter"');
    expect(css).toContain('font-family: "MAL Noto Serif SC"');
    expect(css).toContain('font-family: "MAL JetBrains Mono"');
    expect(css).toContain("font-display: swap");
    expect(css).toContain("/fonts/inter-regular.woff2");
    expect(css).toContain("/fonts/noto-serif-sc-regular.woff2");
    expect(css).toContain("/fonts/jetbrains-mono-regular.woff2");
  });

  it("defines role-based font tokens without loosening the compact global rhythm", () => {
    expect(css).toContain("--font-ui:");
    expect(css).toContain("--font-content:");
    expect(css).toContain("--font-mono:");
    expect(css).toContain("font-family: var(--font-ui)");
    expect(css).not.toContain("line-height: 1.7;");
  });

  it("provides compact content, table, and floating-surface typography hooks", () => {
    expect(css).toContain(".font-content");
    expect(css).toContain(".markdown-view");
    expect(css).toContain("table.compact-table");
    expect(css).toContain(".panel-popover");
    expect(css).toContain("padding: var(--control-padding-y) var(--control-padding-x)");
  });
});

describe("font pipeline wiring", () => {
  it("defines the four role tokens with CJK fallbacks and a display stack", () => {
    for (const name of ["--font-ui", "--font-display", "--font-content", "--font-mono"]) {
      expect(token(name), name).not.toBe("");
    }
    const ui = token("--font-ui");
    const inter = ui.indexOf('"MAL Inter"');
    expect(inter).toBeGreaterThanOrEqual(0);
    expect(ui.indexOf('"MAL Noto Sans SC"')).toBeGreaterThan(inter);
    expect(ui.indexOf('"MAL Noto Sans JP"')).toBeGreaterThan(inter);
    expect(token("--font-display").trim()).toMatch(/^"MAL EB Garamond", "MAL Noto Serif SC"/);
  });

  it("declares every MAL family used by a token", () => {
    const used = new Set(
      ["--font-ui", "--font-display", "--font-content", "--font-mono"].flatMap(
        (name) => token(name).match(/"MAL [^"]+"/g) ?? [],
      ),
    );
    expect(used.size).toBeGreaterThan(0);
    for (const family of used) {
      expect(
        fontFaces.some((face) => face.includes(`font-family: ${family}`)),
        family,
      ).toBe(true);
    }
  });

  it("keeps each @font-face local, swap-loaded and single-weight", () => {
    expect(fontFaces.length).toBeGreaterThan(0);
    for (const face of fontFaces) {
      const urls = face.match(/url\("[^"]+"\)/g) ?? [];
      expect(urls.length, face).toBe(1);
      expect(urls[0], face).toMatch(/^url\("\/fonts\/[^"/]+\.woff2"\)$/);
      expect(face, face).toContain("font-display: swap");
      const weight = face.match(/font-weight:\s*([^;]+);/)?.[1]?.trim() ?? "";
      if (/^\d+$/.test(weight)) continue;
      expect(face, `范围字重必须标注回退：${face}`).toContain("/* 回退 */");
    }
  });

  it("sets the display family on page and empty-state titles", () => {
    for (const selector of [".page-title", ".empty-state-title"]) {
      const body =
        css.match(new RegExp(`${selector.replace(".", "\\.")}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
      expect(body, selector).toContain("font-family: var(--font-display)");
    }
  });

  it("references every manifest output from some @font-face", () => {
    for (const { output } of manifest.fonts) {
      expect(
        fontFaces.some((face) => face.includes(`/fonts/${output}"`)),
        output,
      ).toBe(true);
    }
  });

  it("keeps each @font-face unicode-range identical to its manifest record", () => {
    const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
    for (const { output, unicodeRange } of manifest.fonts) {
      const face = fontFaces.find((item) => item.includes(`/fonts/${output}"`)) ?? "";
      const range = face.match(/unicode-range:\s*([^;]+);/)?.[1] ?? "";
      expect(normalize(range), output).toBe(normalize(unicodeRange));
    }
  });
});
