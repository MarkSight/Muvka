import type { PromptDependencyManifest } from "@markartland/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type PromptBasisPreviewLabels, PromptBasisPreviewPanel } from "./PromptBasisPreview";

const labels: PromptBasisPreviewLabels = {
  title: "生成依据预览",
  close: "关闭",
  empty: "暂无依据数据",
  rawToggle: "查看原始摘要",
  requirement: {
    required: "必需",
    conditional: "有条件",
    optional: "可选",
    forbidden: "禁止",
  },
};

function manifest(overrides: Partial<PromptDependencyManifest> = {}): PromptDependencyManifest {
  return {
    version: 1,
    target: { kind: "storyboard", id: "sb_1" },
    nodes: [],
    receipts: [],
    closed: true,
    fingerprint: "fp_1",
    ...overrides,
  };
}

describe("D-025 PromptBasisPreviewPanel", () => {
  it("空依赖闭包时显示空态提示，不渲染节点列表", () => {
    const html = renderToStaticMarkup(
      <PromptBasisPreviewPanel manifest={manifest()} labels={labels} onClose={() => undefined} />,
    );
    expect(html).toContain("暂无依据数据");
    expect(html).not.toContain("<li");
  });

  it("带 detail 的节点把 detail 作为主内容展示，不落入折叠区", () => {
    const html = renderToStaticMarkup(
      <PromptBasisPreviewPanel
        manifest={manifest({
          nodes: [
            {
              id: "blocking",
              source: "storyboards:blocking",
              requirement: "required",
              order: 0,
              fingerprint: "fp_b",
              summary: '{"blocking":{}}',
              detail: "舞台 6x4 米，演员A 面朝北，机位中景",
            },
          ],
          receipts: [{ nodeId: "blocking", consumption: ["constrain"], evidence: "空间走位" }],
        })}
        labels={labels}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain("空间走位");
    expect(html).toContain("舞台 6x4 米，演员A 面朝北，机位中景");
    expect(html).toContain("必需");
    expect(html).not.toContain("<details");
  });

  it("无 detail 的节点把 summary 放进折叠区，不作为主内容直出", () => {
    const html = renderToStaticMarkup(
      <PromptBasisPreviewPanel
        manifest={manifest({
          nodes: [
            {
              id: "project",
              source: "projects",
              requirement: "required",
              order: 0,
              fingerprint: "fp_p",
              summary: '{"artStyle":"2d_flat_design","id":"prj_1"}',
            },
          ],
          receipts: [{ nodeId: "project", consumption: ["constrain"], evidence: "项目风格" }],
        })}
        labels={labels}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain("项目风格");
    expect(html).toContain("<details");
    expect(html).toContain("查看原始摘要");
    expect(html).toContain(
      "{&quot;artStyle&quot;:&quot;2d_flat_design&quot;,&quot;id&quot;:&quot;prj_1&quot;}",
    );
  });

  it("evidence 缺失时回退到 node.source 作为标题", () => {
    const html = renderToStaticMarkup(
      <PromptBasisPreviewPanel
        manifest={manifest({
          nodes: [
            {
              id: "n1",
              source: "fallback_source",
              requirement: "optional",
              order: 0,
              fingerprint: "fp_n1",
              summary: "{}",
            },
          ],
        })}
        labels={labels}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain("fallback_source");
    expect(html).toContain("可选");
  });
});
