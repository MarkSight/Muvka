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
