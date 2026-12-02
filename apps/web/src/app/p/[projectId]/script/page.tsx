"use client";

/**
 * 剧本工作区的页面壳：正文独立呈现，项目级规划按场景归入次级标签。
 *
 * 数据通道：只读 `["project", projectId]`（项目布局已经写入这份缓存，这里是缓存命中而不是第二次请求）
 * 拿到 `projectType` 决定标签集合；标签内的数据由 `WorkspaceTabs` 和各面板自己取。
 * 状态集合：本页没有 loading / empty / error 分支——`projectType` 未就绪时按默认场景取标签并照常渲染。
 * 边界：文档读写与生成入口都在各面板（`EpisodeScriptsPanel`、`PromoPlanningFlow` 等），本页只负责组装。
 * 布局：路由局部样式把文档切换、分集索引、正文和生成工具分层；不接管共享面板的交互或数据。
 * 不变量：
 *   1. 广告三件套标签只在 `ad_series` 出现，其他场景拿到的是同一批基础标签；
 *   2. 游戏买量（`game_promo`）走独立分支，整页换成 `PromoPlanningFlow`，不进标签体系；
 *      片段规划表只属于买量的 `clip_plan` 链路，其他场景（含漫剧）不得在这里追加，
 *      否则漫剧剧本页底部会多出一张没有下游消费的片段计划表；
 *   3. 被 `apps/web/src/app/p/[projectId]/workflowAnchorWiring.test.tsx` 按源码文本扫描：必须保留
 *      `useWorkflowAnchor` / `setAnchor` 与 `objectKind: "script_episode"` 的锚点写法。
 */

import { EpisodeScriptsPanel } from "@/components/EpisodeScriptsPanel";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { CampaignConceptBoard } from "@/components/ad/CampaignConceptBoard";
import { ProductBriefPanel } from "@/components/ad/ProductBriefPanel";
import { SellingPointsPanel } from "@/components/ad/SellingPointsPanel";
import { BranchGraphEditor } from "@/components/branch/BranchGraphEditor";
import { PromoPlanningFlow } from "@/components/promo/PromoPlanningFlow";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { requestOpenTermReplace } from "@/components/textReplace/ProjectTermReplaceDialog";
import { useWorkflowAnchor } from "@/components/workflow/useWorkflowAnchor";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { scenarioDocumentLabel } from "@/lib/scenarios/documentLabels";
import { useQuery } from "@tanstack/react-query";
import { useParams, useSearchParams } from "next/navigation";
import { useState } from "react";
import "./scriptWorkbench.css";

/**
 * 剧本工作区页面：按 `projectType` 组装标签集合，买量场景走 `PromoPlanningFlow` 分支。
 *
 * 标签集合与场景的对应关系见文件头「不变量」；`setAnchor` 由选集控件回写工作流锚点。
 */
export default function ScriptPage() {
  const { t } = useI18n();
  const [planningVisited, setPlanningVisited] = useState(false);
  const { projectId } = useParams<{ projectId: string }>();
  const searchParams = useSearchParams();
  const episodeId = searchParams.get("objectKind") === "script_episode" ? searchParams.get("objectId") : null;
  const { setAnchor } = useWorkflowAnchor(projectId);
  // 与项目布局同一个 query key，实际是读缓存，不会再发一次请求。
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${projectId}`),
  });
  // 项目还没读到时按默认场景取标签（`scenarioDocumentLabel` 对未知 id 有兜底），不阻塞首屏。
  const scenarioId = project.data?.project.projectType ?? null;
  const isAdSeries = scenarioId === "ad_series";
  const isGameVideo = scenarioId === "game_video";
  const isGamePromo = scenarioId === "game_promo";

  // 买量场景没有文档标签体系，整页直接换成片段计划流程，提前返回。
  if (isGamePromo) {
    return (
      <div className="script-workbench">
        <PageToolbar title={t.script} bleed />
        <PromoPlanningFlow projectId={projectId} />
      </div>
    );
  }

  const baseTabs = [
    { kind: "skeleton", label: scenarioDocumentLabel(t, scenarioId, "skeleton") },
    // 分线结构标签只在 game_video 场景出现，其他场景的标签数组里没有它。
    ...(isGameVideo
      ? [
          {
            kind: "branch-graph",
            label: scenarioDocumentLabel(t, scenarioId, "branchGraph"),
            children: <BranchGraphEditor projectId={projectId} />,
          },
        ]
      : []),
    { kind: "strategy", label: scenarioDocumentLabel(t, scenarioId, "strategy") },
  ];

  const adTabs = isAdSeries
    ? [
        {
          kind: "ad-product",
          label: t.adProductBrief,
          children: <ProductBriefPanel projectId={projectId} />,
        },
        {
          kind: "ad-selling-points",
          label: t.adSellingPoints,
          children: <SellingPointsPanel projectId={projectId} />,
        },
        {
          kind: "ad-concept",
          label: t.adCampaignConcept,
          children: <CampaignConceptBoard projectId={projectId} />,
        },
      ]
    : [];

  return (
    <div className="script-workbench">
      <PageToolbar
        title={t.script}
        bleed
        actions={
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={requestOpenTermReplace}
          >
            {t.termReplaceTitle}
          </button>
        }
      />
      <section className="script-episode-desk" aria-label={t.episodeScripts}>
        <EpisodeScriptsPanel
          key={projectId}
          projectId={projectId}
          requestedEpisodeId={episodeId}
          onFocusEpisode={(episodeId) =>
            setAnchor({ stageId: "script", objectKind: "script_episode", objectId: episodeId })
          }
        />
      </section>
      <details
        className="panel script-documents"
        onToggle={(event) => {
          if (event.currentTarget.open) setPlanningVisited(true);
        }}
      >
        <summary>{baseTabs.map(({ label }) => label).join(" · ")}</summary>
        {planningVisited && <WorkspaceTabs projectId={projectId} tabs={[...baseTabs, ...adTabs]} />}
      </details>
    </div>
  );
}
