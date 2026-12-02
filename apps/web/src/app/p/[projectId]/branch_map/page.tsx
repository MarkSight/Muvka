"use client";

/** 编辑、模拟与检查共用一份项目分支图，各个视图保留自身操作状态。 */

import { type BranchGraphData, BranchGraphEditor } from "@/components/branch/BranchGraphEditor";
import { BranchIntegrityPanel } from "@/components/branch/BranchIntegrityPanel";
import { BranchSimulator } from "@/components/branch/BranchSimulator";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useState } from "react";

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
  const [inspection, setInspection] = useState<"edit" | "simulate" | "integrity">("edit");

  return (
    <div className="stage-screen branch-screen">
      <PageToolbar
        title={t.branchMapTitle}
        bleed
        tabs={
          <div className="branch-tool-switch">
            <button
              type="button"
              className="stage-filter-choice"
              aria-pressed={inspection === "edit"}
              onClick={() => setInspection("edit")}
            >
              {t.branchGraphEditor}
            </button>
            <button
              type="button"
              className="stage-filter-choice"
              aria-pressed={inspection === "simulate"}
              onClick={() => setInspection("simulate")}
            >
              {t.branchSimulator}
            </button>
            <button
              type="button"
              className="stage-filter-choice"
              aria-pressed={inspection === "integrity"}
              onClick={() => setInspection("integrity")}
            >
              {t.branchIntegrity}
            </button>
          </div>
        }
      />
      <div className="branch-layout">
        <div className="branch-editor" hidden={inspection !== "edit"}>
          <p className="mb-3 text-13 text-fg-muted">{t.branchMapPurpose}</p>
          <BranchGraphEditor projectId={projectId} />
        </div>
        <section
          hidden={inspection !== "simulate"}
          className="branch-inspection"
          aria-label={t.branchSimulator}
        >
          <BranchSimulator graph={graph} />
        </section>
        <section
          hidden={inspection !== "integrity"}
          className="branch-inspection"
          aria-label={t.branchIntegrity}
        >
          <BranchIntegrityPanel graph={graph} />
        </section>
      </div>
    </div>
  );
}
