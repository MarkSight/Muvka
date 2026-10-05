/**
 * 商品简报：广告场景的基础输入，列出商品名称、品类、规格与参考图。
 *
 * UI owner：广告脚本页的「商品」页签（`app/p/[projectId]/script/page.tsx`）。
 * 数据来源：只读 `/api/projects/<项目 id>/assets?type=product`，取响应里的 `products`；
 * 字段缺失按空列表处理，所以请求失败与真的没有商品在界面上是同一个空态。
 * 渲染状态：loading、empty、卡片列表；没有单独的错误态与生成入口（商品是人工录入的输入源）。
 * 响应式：窄屏单列、`md` 两列；参考图固定 24 宽（Tailwind 间距单位），无动画。
 */
"use client";

import { MediaPreview } from "@/components/MediaPreview";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { Package } from "lucide-react";

/** 一条商品；`referenceImagePath` 为 null 时只显示文字信息。 */
interface ProductInfo {
  id: string;
  name: string;
  category: string;
  specs: string;
  description: string;
  referenceImagePath: string | null;
}

/** 商品简报列表；`projectId` 参与查询键，切项目即换缓存。 */
export function ProductBriefPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const product = useQuery({
    queryKey: ["ad-product", projectId],
    queryFn: () =>
      api<{ products: ProductInfo[] }>(`/api/projects/${projectId}/assets?type=product`),
  });

  const items = product.data?.products ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Package size={16} className="text-fg-muted" />
        <h2 className="text-14 font-medium text-fg-heading">{t.adProductBrief}</h2>
        <span className="text-12 text-fg-subtle">{t.adProductBrief_desc}</span>
      </div>

      {product.isLoading ? (
        <div className="panel p-4 text-14 text-fg-subtle">{t.loading}</div>
      ) : items.length === 0 ? (
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "action",
            titleKey: "empty",
            bodyKey: "adProductBrief_desc",
          }}
        />
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {items.map((item) => (
            <div key={item.id} className="panel result-surface result-structured flex gap-3 p-3">
              {item.referenceImagePath && (
                <div className="w-24 shrink-0">
                  <MediaPreview
                    projectId={projectId}
                    src={item.referenceImagePath}
                    kind="image"
                    ratio="1:1"
                    state="succeeded"
                    className="w-full"
                  />
                </div>
              )}
              <div className="min-w-0 flex-1 space-y-1.5">
                <h3 className="truncate text-14 font-medium text-fg-heading">{item.name}</h3>
                {item.category && <span className="chip bg-chip text-fg">{item.category}</span>}
                {item.specs && (
                  <p className="text-12 leading-relaxed text-fg-muted">{item.specs}</p>
                )}
                {item.description && (
                  <p className="line-clamp-3 text-12 leading-relaxed text-fg-subtle">
                    {item.description}
                  </p>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
