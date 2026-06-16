import { describe, expect, it } from "vitest";
import { skillDescription, skillExecutionLabel } from "./skillDisplay";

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
