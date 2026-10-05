/**
 * 交付清单：列出最终交付物（交付资产与交付变体）及其审批状态，顶部给出通过数量与导出入口。
 *
 * UI owner：广告生产页的「交付」页签（`app/p/[projectId]/production/page.tsx`）。
 * 数据来源：只读 `/api/projects/<项目 id>/workspaces/delivery/versions`，取响应里的 `deliveries`；
 * 字段缺失按空列表处理，请求失败走错误态提示与重试按钮，不再落成空态。
 * 渲染状态：loading、error、empty、列表。
 * 已知未接：两个导出按钮（批量与单条）没有导出实现，禁用并提示「未开放」，点了不会有动作。
 * 响应式：单列列表，不做断点分叉；无动画。
 */
"use client";

import { StateChip } from "@/components/StateChip";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Download } from "lucide-react";

/** 一条交付物；`kind` 区分交付资产与交付变体，`platform` 为 null 表示不分平台。 */
interface DeliveryItem {
  id: string;
  kind: "asset" | "variant";
  name: string;
  platform: string | null;
  format: string;
  state: string;
  /** 产出文件路径；null 表示还没有可导出的文件。 */
  outputPath: string | null;
}

/** 交付清单；`projectId` 参与查询键，切项目即换缓存。 */
export function DeliveryChecklist({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const data = useQuery({
    queryKey: ["ad-delivery", projectId],
    queryFn: () =>
      api<{ deliveries: DeliveryItem[] }>(
        `/api/projects/${projectId}/workspaces/delivery/versions`,
      ),
  });

  const items = data.data?.deliveries ?? [];
  const approvedCount = items.filter((item) => item.state === "approved").length;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <CheckCircle2 size={16} className="text-fg-muted" />
        <h2 className="text-14 font-medium text-fg-heading">{t.adDelivery}</h2>
        <span className="text-12 text-fg-subtle">{t.adDelivery_desc}</span>
      </div>

      {data.isLoading ? (
        <div className="panel p-4 text-14 text-fg-subtle">{t.loading}</div>
      ) : data.isError ? (
        <div className="panel flex items-center justify-between gap-2 p-4">
          <span className="text-13 text-status-danger-fg">{t.operationFailed}</span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => void data.refetch()}>
            {t.retry}
          </button>
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "action",
            titleKey: "empty",
            bodyKey: "adDelivery_desc",
          }}
        />
      ) : (
        <>
          <div className="flex items-center gap-3">
            <span className="text-12 tabular-nums text-fg-subtle">
              {approvedCount}/{items.length} approved
            </span>
            {approvedCount > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled
                title={t.deliveryExportNotAvailable}
              >
                <Download size={12} />
                {t.adExportAll}
              </button>
            )}
          </div>
          <div className="space-y-2">
            {items.map((item) => (
              <div
                key={item.id}
                className="panel result-surface result-structured flex items-center gap-3 p-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h3 className="truncate text-14 font-medium text-fg-heading">{item.name}</h3>
                    <span className="chip bg-chip text-fg">
                      {item.kind === "variant" ? t.adDeliveryVariant : t.adDeliveryAsset}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-2">
                    {item.platform && (
                      <span className="chip bg-chip text-fg-subtle">{item.platform}</span>
                    )}
                    <span className="chip bg-chip text-fg-subtle">{item.format}</span>
                  </div>
                </div>
                <StateChip state={item.state} />
                {item.state === "approved" && item.outputPath && (
                  <button
                    type="button"
                    className="btn-ghost btn-xs shrink-0"
                    disabled
                    title={t.deliveryExportNotAvailable}
                  >
                    <Download size={12} />
                    {t.adExportDelivery}
                  </button>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
