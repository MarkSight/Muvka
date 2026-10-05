/**
 * 广告场景的创意概念看板：把策略阶段产出的概念（视觉调性、叙事方向、参考图）摆成画布墙。
 *
 * UI owner：广告脚本页的「概念」页签（`app/p/[projectId]/script/page.tsx`）。
 * 数据来源：只读 `/api/projects/<项目 id>/workspaces/campaign_concept/versions`，取响应里的
 * `concepts`；字段缺失按空列表处理，所以请求失败与真的没有概念在界面上是同一个空态。
 * 渲染状态：loading、empty（带生成入口）、列表；没有单独的错误态。
 * 空态动作：生成按钮派 `strategy` 创意文档任务，任务跑完由项目变更事件驱动本页重取，组件自己不轮询。
 * 响应式：窄屏单列、`md` 两列、`lg` 三列；无动画与触控专有分支。
 */
"use client";

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MediaPreview } from "@/components/MediaPreview";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { Lightbulb } from "lucide-react";

/** 工作区版本接口返回的一条概念；`referenceImagePath` 为 null 时卡片只显示文字。 */
interface ConceptItem {
  id: string;
  title: string;
  visualTone: string;
  narrativeDirection: string;
  description: string;
  referenceImagePath: string | null;
  state: string;
}

/** 创意概念墙；`projectId` 直接作为查询键的一部分，切项目即换缓存。 */
export function CampaignConceptBoard({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const data = useQuery({
    queryKey: ["ad-concepts", projectId],
    queryFn: () =>
      api<{ concepts: ConceptItem[] }>(
        `/api/projects/${projectId}/workspaces/campaign_concept/versions`,
      ),
  });

  const items = data.data?.concepts ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Lightbulb size={16} className="text-fg-muted" />
        <h2 className="text-14 font-medium text-fg-heading">{t.adCampaignConcept}</h2>
        <span className="text-12 text-fg-subtle">{t.adCampaignConcept_desc}</span>
      </div>

      {data.isLoading ? (
        <div className="panel p-4 text-14 text-fg-subtle">{t.loading}</div>
      ) : items.length === 0 ? (
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "action",
            titleKey: "empty",
            bodyKey: "adCampaignConcept_desc",
          }}
          action={
            <CreativeDocumentGenerateButton
              projectId={projectId}
              target="strategy"
              label={t.adGenerateConcept}
            />
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {items.map((concept) => (
            <div
              key={concept.id}
              className="panel result-surface result-structured flex flex-col overflow-hidden"
            >
              {concept.referenceImagePath && (
                <div className="border-b border-line">
                  <MediaPreview
                    projectId={projectId}
                    src={concept.referenceImagePath}
                    kind="image"
                    ratio="16:9"
                    state="succeeded"
                    className="w-full"
                  />
                </div>
              )}
              <div className="flex-1 space-y-2 p-3">
                <h3 className="text-14 font-medium text-fg-heading">{concept.title}</h3>
                {concept.description && (
                  <p className="line-clamp-3 text-12 leading-relaxed text-fg-muted">
                    {concept.description}
                  </p>
                )}
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {concept.visualTone && (
                    <span className="chip bg-chip text-fg">
                      {t.adVisualTone}: {concept.visualTone}
                    </span>
                  )}
                  {concept.narrativeDirection && (
                    <span className="chip bg-chip text-fg">
                      {t.adNarrativeDirection}: {concept.narrativeDirection}
                    </span>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
