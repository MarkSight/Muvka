"use client";

import { MediaPreview } from "@/components/MediaPreview";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { Package } from "lucide-react";

interface ProductInfo {
  id: string;
  name: string;
  category: string;
  specs: string;
  description: string;
  referenceImagePath: string | null;
}

/**
 * Product brief panel — displays product materials, specs and reference
 * images for the ad_series scenario. Product data is stored as a creative
 * document with kind "product_brief" in the shared workspace system.
 */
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
        <Package size={16} className="text-zinc-400" />
        <h2 className="text-sm font-medium text-white">{t.adProductBrief}</h2>
        <span className="text-xs text-zinc-500">{t.adProductBrief_desc}</span>
      </div>

      {product.isLoading ? (
        <div className="panel p-4 text-sm text-zinc-500">{t.loading}</div>
      ) : items.length === 0 ? (
        <div className="panel space-y-3 p-4">
          <p className="text-sm text-zinc-500">{t.empty}</p>
          <p className="text-xs text-zinc-600">{t.adProductBrief_desc}</p>
        </div>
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
                <h3 className="truncate font-medium text-white">{item.name}</h3>
                {item.category && (
                  <span className="chip bg-zinc-800 text-zinc-400">{item.category}</span>
                )}
                {item.specs && (
                  <p className="text-xs leading-5 text-zinc-400">{item.specs}</p>
                )}
                {item.description && (
                  <p className="line-clamp-3 text-xs leading-5 text-zinc-500">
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
