/**
 * 我的空间样式完整性：`CreationSpace.tsx` 用到的每个 `creation-space-*` / `space-*` 类，
 * 在 `creationHome.css` 里都必须有对应规则。
 *
 * 为什么用源码断言：样式缺失是静态问题（类名与样式表脱节），不需要渲染；2026-09-25 的首页重构合并把整段
 * 「我的空间」规则从样式表里丢掉，页面退化成无间距的原始 HTML（F-036），当时没有任何检查能发现。
 * 被扫描文件：`CreationSpace.tsx` 与 `creationHome.css`。类名取自 `className="…"` 字面量，
 * 动态拼接的类名不在覆盖范围内（该组件目前没有）。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const tsx = readFileSync(new URL("./CreationSpace.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("./creationHome.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

/** 组件里 `className="…"` 字面量出现过的、属于「我的空间」命名空间的类。 */
function usedSpaceClasses(): string[] {
  const out = new Set<string>();
  for (const match of tsx.matchAll(/className="([^"]+)"/g)) {
    for (const token of (match[1] ?? "").split(/\s+/)) {
      if (/^(?:creation-space|space)(?:-|$)/.test(token)) out.add(token);
    }
  }
  return [...out].sort();
}

describe("CreationSpace styles", () => {
  it("finds the space classes the component uses", () => {
    expect(usedSpaceClasses().length).toBeGreaterThan(30);
  });

  it("has a CSS rule for every class CreationSpace uses", () => {
    const missing = usedSpaceClasses().filter((cls) => !new RegExp(`\.${cls}(?![\w-])`).test(css));
    expect(missing).toEqual([]);
  });
});
