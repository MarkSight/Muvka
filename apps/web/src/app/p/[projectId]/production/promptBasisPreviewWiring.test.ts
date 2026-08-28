import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  fileURLToPath(new URL("../production/page.tsx", import.meta.url)),
  "utf8",
);

describe("D-025 生成前依据预览接线", () => {
  it("分镜表格提供预览触发按钮，命中只读预览接口，渲染友好节点面板", () => {
    expect(source).toContain("t.promptBasisPreviewButton");
    expect(source).toContain("/api/projects/${projectId}/prompts/preview?kind=storyboard&id=");
    expect(source).toContain("<PromptBasisPreviewPanel");
    // Lazy: the basis query is gated on a row actually being expanded, not
    // fired for every row in the table.
    expect(source).toContain("enabled: !!previewStoryboardId");
  });
});
