/** 目录必须按实际保存段展示；过期检查点不能盖住人工正文，代码块和前言不得丢失。 */
import { describe, expect, it } from "vitest";
import { skeletonSegments } from "./skeletonSegments";

const firstStep = { key: "source:0", kind: "source", content: "## Source one\n\nSOURCE_ONE" };
const steps = [
  firstStep,
  { key: "source:1", kind: "source", content: "## Source two\n\nSOURCE_TWO" },
];

/** 只构造界面消费字段，保存契约的其余字段仍归服务端 owner。 */
function checkpoint(values = steps, completed = false) {
  return { skeletonGeneration: { format: "skeleton-generation-v1", completed, steps: values } };
}

describe("skeletonSegments", () => {
  it("projects 84 saved stages with stable keys and preserves every body", () => {
    const stages = Array.from({ length: 84 }, (_, index) => ({
      key: `source:${index}`,
      kind: "source",
      content: `## Source ${index}\n\nBODY_${index}`,
    }));
    const result = skeletonSegments(
      stages.map((stage) => stage.content).join("\n\n"),
      checkpoint(stages),
    );
    expect(result).toHaveLength(84);
    expect(result[42]).toEqual({ ...stages[42], title: "Source 42" });
  });

  it("expands episode batches and keeps source and plan accessible after completion", () => {
    const stages = [
      ...steps,
      { key: "plan", kind: "plan", content: "PLAN" },
      { key: "plan:notes", kind: "plan_notes", content: "HIDDEN_NOTES", auxiliary: true },
      {
        key: "episodes:1",
        kind: "episodes",
        content: "unused",
        episodes: [
          { episode: 1, content: "## Episode 1\n\nONE" },
          { episode: 2, content: "## Episode 2\n\nTWO" },
        ],
      },
      { key: "overview", kind: "overview", content: "## Overview\n\nOVERVIEW" },
    ];
    const content = "## Overview\n\nOVERVIEW\n\n## Episode 1\n\nONE\n\n## Episode 2\n\nTWO";
    const result = skeletonSegments(content, checkpoint(stages, true));
    expect(result.map((segment) => segment.key)).toEqual([
      "source:0",
      "source:1",
      "plan",
      "episodes:1:1",
      "episodes:1:2",
      "overview",
    ]);
    expect(
      result.some((segment) => segment.content === "unused" || segment.content === "HIDDEN_NOTES"),
    ).toBe(false);
  });

  it("uses the edited body when saved checkpoint content no longer matches", () => {
    const result = skeletonSegments("## Edited\n\nNEW_BODY", checkpoint());
    expect(result).toHaveLength(1);
    expect(result[0]?.content).toContain("NEW_BODY");
    expect(result[0]?.content).not.toContain("SOURCE_ONE");
  });

  it("keeps preamble, nested headings and fenced code in legacy documents", () => {
    const content =
      "Intro\n\n## One\n\n### Nested\n\n```md\n# Code heading\n## Also code\n```\n\n## Two\n\nEnd";
    const result = skeletonSegments(content);
    expect(result.map((segment) => segment.title)).toEqual([undefined, "One", "Two"]);
    expect(result.map((segment) => segment.content).join("")).toBe(content);
    expect(result[1]?.content).toContain("## Also code");
  });

  it.each([
    undefined,
    { skeletonGeneration: { format: "future", completed: false, steps } },
    checkpoint([firstStep, firstStep]),
    {
      skeletonGeneration: {
        format: "skeleton-generation-v1",
        completed: false,
        steps: [{ content: 3 }],
      },
    },
  ])("keeps plain legacy content for missing, unknown or invalid checkpoints: %j", (structured) => {
    const content = "Plain text without headings";
    expect(skeletonSegments(content, structured)).toEqual([
      { key: "markdown:0", title: undefined, content },
    ]);
  });

  it("shows no saved entries for empty or cleared content", () => {
    expect(skeletonSegments(" \n", checkpoint())).toEqual([]);
  });
});
