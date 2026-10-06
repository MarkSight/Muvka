"use client";

/**
 * 分支地图页的 owner：左边是分支图编辑器，右边是模拟器与完整性检查两个只读面板。
 *
 * 数据通道：查一次工作区文档 `workspaces/branch_graph`（内容是 JSON 文本），把解析出来的图交给
 * 右侧两个面板；左侧的 `BranchGraphEditor` 用的是同一个 query key，读写都由它自己负责，本页
 * 不参与它的保存流程，也不消费 SSE。
 * 状态集合：没有 loading 分档；工作区内容缺失或解析失败都回落到空图（`EMPTY_GRAPH`），页面
 * 不报错，两个面板按空图渲染。降级是有意的：分支图还没生成时不该挡住编辑器。
 * 响应式：`lg`（1024，与 `viewportModel` 的 laptop 下限一致）以上分两栏，编辑器占剩余宽度、
 * 右栏固定 320px；`lg` 以下右栏落到编辑器下方堆叠。
 * 动画：本页没有动画。
 */

import { type BranchGraphData, BranchGraphEditor } from "@/components/branch/BranchGraphEditor";
import { BranchIntegrityPanel } from "@/components/branch/BranchIntegrityPanel";
import { BranchSimulator } from "@/components/branch/BranchSimulator";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";

/** 工作区缺失或内容非法时用的空图；常量实例共享，引用相等便于子组件的 memo 判断。 */
const EMPTY_GRAPH: BranchGraphData = { nodes: [], edges: [] };

/**
 * 分支地图页；路由段用的就是场景目录里的 snake_case stage id `branch_map`。
 *
 * 工作区存的是 JSON 字符串，解析失败按空图处理（见上面的文件头）。
 */
export default function BranchMapPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();

  const graphQuery = useQuery({
    queryKey: ["workspace", projectId, "branch_graph"],
    queryFn: () =>
      api<{ workspace?: { content: string } }>(
        `/api/projects/${projectId}/workspaces/branch_graph`,
      ).then((res) => {
        if (!res.workspace?.content) return EMPTY_GRAPH;
        try {
          return JSON.parse(res.workspace.content) as BranchGraphData;
        } catch {
          return EMPTY_GRAPH;
        }
      }),
  });

  const graph = graphQuery.data ?? EMPTY_GRAPH;

  return (
    <div className="space-y-6">
      <PageToolbar title={t.branchMapTitle} bleed />
      <p className="text-14 text-fg-muted">{t.branchMapPurpose}</p>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-6">
          <BranchGraphEditor projectId={projectId} />
        </div>

        <div className="space-y-6">
          <div className="rounded-xl border border-line bg-panel p-4">
            <BranchSimulator graph={graph} />
          </div>
          <div className="rounded-xl border border-line bg-panel p-4">
            <BranchIntegrityPanel graph={graph} />
          </div>
        </div>
      </div>
    </div>
  );
}
