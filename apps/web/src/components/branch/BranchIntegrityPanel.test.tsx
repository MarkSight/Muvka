/**
 * 分支地图页空图状态：完整性三项检查不得在没有数据时显示「通过」，「Add decision point」只保留一处主入口。
 *
 * fixture：`useI18n` 换成 `DICTIONARIES.en`；react-query 用假返回顶替请求，`renderToStaticMarkup` 出静态 HTML。
 * 守护的契约：空图时三项检查显示「暂无数据」而不是绿色 ✓；空图时编辑器画布占位是唯一的新增入口
 * （页头按钮隐藏，试玩器不再复述同一文案）；有节点后页头按钮才出现；页头有页面用途说明。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchGraphData } from "./BranchGraphEditor";

const en = DICTIONARIES.en;

const mocks = vi.hoisted(() => ({ graph: { nodes: [], edges: [] } as unknown }));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: mocks.graph, isLoading: false }),
  useMutation: () => ({ mutate: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ projectId: "prj_1" }) }));
vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: en }) }));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));

import BranchMapPage from "@/app/p/[projectId]/branch_map/page";
import { BranchGraphEditor } from "./BranchGraphEditor";
import { BranchIntegrityPanel } from "./BranchIntegrityPanel";
import { BranchSimulator } from "./BranchSimulator";

const empty: BranchGraphData = { nodes: [], edges: [] };
const healthy: BranchGraphData = {
  nodes: [
    { id: "s", type: "start", label: "Start", depth: 0 },
    { id: "e", type: "ending", label: "End", depth: 1 },
  ],
  edges: [{ from: "s", to: "e" }],
};

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("BranchIntegrityPanel empty graph", () => {
  it("shows no-data instead of green checks when the graph has no nodes", () => {
    const html = renderToStaticMarkup(<BranchIntegrityPanel graph={empty} />);
    expect(html).not.toContain("✓");
    // 状态行一处加三项检查各一处。
    expect(count(html, en.branchNoData)).toBe(4);
  });

  it("still shows passing checks for a healthy graph", () => {
    const html = renderToStaticMarkup(<BranchIntegrityPanel graph={healthy} />);
    expect(count(html, "✓")).toBe(3);
    expect(html).not.toContain(en.branchNoData);
  });
});

describe("branch map entry points", () => {
  beforeEach(() => {
    mocks.graph = empty;
  });

  it("keeps a single add-decision-point entry on an empty graph", () => {
    const html =
      renderToStaticMarkup(<BranchGraphEditor projectId="prj_1" />) +
      renderToStaticMarkup(<BranchSimulator graph={empty} />);
    expect(count(html, en.branchAddDecision)).toBe(1);
  });

  it("shows the header add button once nodes exist", () => {
    mocks.graph = healthy;
    const html = renderToStaticMarkup(<BranchGraphEditor projectId="prj_1" />);
    expect(count(html, en.branchAddDecision)).toBeGreaterThanOrEqual(1);
  });

  it("explains what the page is for", () => {
    const html = renderToStaticMarkup(<BranchMapPage />);
    expect(html).toContain(en.branchMapPurpose);
  });
});
