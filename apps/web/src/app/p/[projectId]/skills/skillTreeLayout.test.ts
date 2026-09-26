/**
 * 技能树布局契约的 tripwire：行密度与勾选框尺寸不变，详情面板不放启用开关。
 *
 * 为什么读源码而不是渲染：技能树的行/箭头/勾选框尺寸是几条类名契约，页面本身要
 * 拉取技能包数据；用源码文本断言能直接看出是行内元素被改了尺寸，还是详情面板越权
 * 放了开关。
 * 切片用 `{selectedSkill ? (` 与 `<SkillMetadata` 当锚点。
 * 守护的契约：行保持紧凑密度（`space-y-0.5`、`px-2 py-1.5`）；箭头与勾选框都塞得进
 * 当前行框（`h-3 w-3 shrink-0`）；启用开关只在行上，详情面板里不得再出现
 * `type="checkbox"` 或 `{t.enabled}`。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(__dirname, "page.tsx"), "utf8");

describe("skill tree layout contract", () => {
  it("keeps the existing compact row density", () => {
    expect(source).toContain('data-skill-tree-row="true"');
    expect(source).toContain("space-y-0.5");
    expect(source).toContain("px-2 py-1.5");
  });

  it("fits arrows and checkboxes inside the current row box", () => {
    expect(source).toContain("h-3 w-3 shrink-0");
    expect(source).toContain('data-skill-toggle="true"');
    expect(source).toContain('className="m-0 h-3 w-3 shrink-0"');
  });

  it("does not render the enable control in the detail panel", () => {
    const detailHeader = source.slice(
      source.indexOf("{selectedSkill ? ("),
      source.indexOf("<SkillMetadata"),
    );
    expect(detailHeader).not.toContain('type="checkbox"');
    expect(detailHeader).not.toContain("{t.enabled}");
  });
});
