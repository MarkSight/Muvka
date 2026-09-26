/**
 * 交付清单：列出最终交付物（交付资产与交付变体）及其审批状态，顶部给出通过数量与导出入口。
 *
 * UI owner：广告生产页的「交付」页签（`app/p/[projectId]/production/page.tsx`）。
 * 数据来源：只读 `/api/projects/<项目 id>/workspaces/delivery/versions`，取响应里的 `deliveries`；
 * 字段缺失按空列表处理，请求失败与真的没有交付物都落成空态提示。
 * 渲染状态：loading、empty、列表；没有单独的错误态。
 * 已知未接：两个导出按钮（批量与单条）当前只有外观，没有点击动作，点了不会有导出。
 * 响应式：单列列表，不做断点分叉；无动画。
 */
"use client";

import { StateChip } from "@/components/StateChip";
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
        <CheckCircle2 size={16} className="text-zinc-400" />
        <h2 className="text-sm font-medium text-white">{t.adDelivery}</h2>
        <span className="text-xs text-zinc-500">{t.adDelivery_desc}</span>
      </div>

      {data.isLoading ? (
        <div className="panel p-4 text-sm text-zinc-500">{t.loading}</div>
      ) : items.length === 0 ? (
        <div className="panel space-y-3 p-4">
          <p className="text-sm text-zinc-500">{t.empty}</p>
          <p className="text-xs text-zinc-600">{t.adDelivery_desc}</p>
        </div>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <span className="text-xs text-zinc-500">
              {approvedCount}/{items.length} approved
            </span>
            {approvedCount > 0 && (
              <button type="button" className="btn text-xs">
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
                    <h3 className="truncate text-sm font-medium text-white">{item.name}</h3>
                    <span className="chip bg-zinc-800 text-zinc-400">
                      {item.kind === "variant" ? t.adDeliveryVariant : t.adDeliveryAsset}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-2">
                    {item.platform && (
                      <span className="chip bg-zinc-800/80 text-zinc-500">{item.platform}</span>
                    )}
                    <span className="chip bg-zinc-800/80 text-zinc-500">{item.format}</span>
                  </div>
                </div>
                <StateChip state={item.state} />
                {item.state === "approved" && item.outputPath && (
                  <button type="button" className="btn-ghost shrink-0 text-xs">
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
