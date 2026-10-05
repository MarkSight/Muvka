/**
 * 卖点列表：展示抽取出的核心卖点、目标人群与情感诉求，按优先级排序。
 *
 * UI owner：广告脚本页的「卖点」页签（`app/p/[projectId]/script/page.tsx`）。
 * 数据来源：只读 `/api/projects/<项目 id>/workspaces/selling_points/versions`，取响应里的
 * `sellingPoints`；字段缺失按空列表处理，请求失败与真的没有卖点都落成同一个空态。
 * 渲染状态：loading、empty（带抽取入口）、列表三态；没有单独的错误态。
 * 空态动作：抽取按钮派 `skeleton` 创意文档任务，任务完成后由项目变更事件驱动本页重取。
 * 响应式：单列列表，不做断点分叉；无动画。
 */
"use client";

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { StateChip } from "@/components/StateChip";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { Target } from "lucide-react";

/** 一条卖点；`priority` 是排序权重，越小越靠前（组件内升序排）。 */
interface SellingPoint {
  id: string;
  title: string;
  description: string;
  audience: string;
  emotionalAppeal: string;
  priority: number;
  state: string;
}

/** 卖点列表；`projectId` 参与查询键，切项目即换缓存。 */
export function SellingPointsPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const data = useQuery({
    queryKey: ["ad-selling-points", projectId],
    queryFn: () =>
      api<{ sellingPoints: SellingPoint[] }>(
        `/api/projects/${projectId}/workspaces/selling_points/versions`,
      ),
  });

  // 序号按排序后的位置生成（1 起），不是 priority 本身——priority 可以是任意整数。
  const items = (data.data?.sellingPoints ?? []).sort((a, b) => a.priority - b.priority);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Target size={16} className="text-fg-muted" />
        <h2 className="text-14 font-medium text-fg-heading">{t.adSellingPoints}</h2>
        <span className="text-12 text-fg-subtle">{t.adSellingPoints_desc}</span>
      </div>

      {data.isLoading ? (
        <div className="panel p-4 text-14 text-fg-subtle">{t.loading}</div>
      ) : items.length === 0 ? (
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "action",
            titleKey: "empty",
            bodyKey: "adSellingPoints_desc",
          }}
          action={
            <CreativeDocumentGenerateButton
              projectId={projectId}
              target="skeleton"
              label={t.adExtractSellingPoints}
            />
          }
        />
      ) : (
        <div className="space-y-2">
          {items.map((point, index) => (
            <div key={point.id} className="panel result-surface result-structured p-3">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent-soft text-12 font-medium tabular-nums text-accent-fg">
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2">
                    <h3 className="text-14 font-medium text-fg-heading">{point.title}</h3>
                    <StateChip state={point.state} />
                  </div>
                  {point.description && (
                    <p className="text-12 leading-relaxed text-fg-muted">{point.description}</p>
                  )}
                  <div className="flex flex-wrap gap-2 pt-1">
                    {point.audience && (
                      <span className="chip bg-chip text-fg">
                        {t.adTargetAudience}: {point.audience}
                      </span>
                    )}
                    {point.emotionalAppeal && (
                      <span className="chip bg-chip text-fg">
                        {t.adEmotionalAppeal}: {point.emotionalAppeal}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
