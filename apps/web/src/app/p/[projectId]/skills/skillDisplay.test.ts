import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { skillDescription, skillExecutionLabel, skillRowLabels } from "./skillDisplay";

describe("skill display i18n", () => {
  it("localizes builtin skill descriptions", () => {
    expect(
      skillDescription("adaptation-strategy", "zh", "Produce the adaptation strategy workspace"),
    ).toBe("生成改编策略工作区：删减/合并、冲突强化、节奏与时长控制。");
    expect(
      skillDescription("adaptation-strategy", "ja", "Produce the adaptation strategy workspace"),
    ).toBe("脚色戦略ワークスペースを作成します（削除/統合、対立強化、テンポ、尺管理）。");
  });

  it("falls back to source descriptions for custom skills", () => {
    expect(skillDescription("custom-skill", "zh", "Custom description")).toBe("Custom description");
  });

  it("localizes execution labels", () => {
    expect(skillExecutionLabel("inject", "zh")).toBe("注入上下文");
    expect(skillExecutionLabel("subagent", "ja")).toBe("サブエージェント");
  });
});

describe("skill row labels", () => {
  it("shows the id only once when it equals the title", () => {
    expect(skillRowLabels("custom-skill", "custom-skill", "en")).toEqual({
      title: "custom-skill",
      id: null,
    });
  });

  it("keeps the id as a secondary label when the title differs", () => {
    expect(skillRowLabels("adaptation-strategy", "adaptation-strategy", "zh")).toEqual({
      title: "改编策略",
      id: "adaptation-strategy",
    });
  });

  it("falls back to the skill name when the node has no id", () => {
    expect(skillRowLabels("custom-skill", "", "en")).toEqual({
      title: "custom-skill",
      id: null,
    });
  });
});

describe("skills page detail pane", () => {
  it("uses the EmptyState primitive when no skill is selected", () => {
    const source = readFileSync(join(__dirname, "page.tsx"), "utf8");
    expect(source).toContain("skillsSelectToViewDetail");
    expect(source).toMatch(/<EmptyState/);
  });
});
