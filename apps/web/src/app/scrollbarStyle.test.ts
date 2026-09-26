/**
 * 全局滚动条样式的 tripwire（扫描 `globals.css`）。
 *
 * 为什么读源码而不是渲染：滚动条是浏览器原生的 `::-webkit-scrollbar` 伪元素样式，
 * jsdom 不做布局也不支持这些伪元素，渲染观察不到任何证据；直接断言 CSS 源文本是唯一
 * 可靠的核对方式。
 * 守护的契约：全局统一细圆角滚动条 —— `scrollbar-width: thin`、12px 轨道、4px 透明边
 * 撑出内边距、999px 圆角、inset 阴影当滑块，并保留 hover 态。
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");

describe("global scrollbar style", () => {
  it("uses a thin rounded global scrollbar", () => {
    expect(css).toContain("scrollbar-width: thin");
    expect(css).toContain("::-webkit-scrollbar");
    expect(css).toContain("width: 12px");
    expect(css).toContain("height: 12px");
    expect(css).toContain("border: 4px solid transparent");
    expect(css).toContain("border-radius: 999px");
    expect(css).toContain("box-shadow: inset 0 0 0 999px");
    expect(css).toContain("::-webkit-scrollbar-thumb:hover");
  });
});
