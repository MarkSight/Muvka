"use client";

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { StateChip } from "@/components/StateChip";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { Target } from "lucide-react";

interface SellingPoint {
  id: string;
  title: string;
  description: string;
  audience: string;
  emotionalAppeal: string;
  priority: number;
  state: string;
}

/**
 * Selling points panel — AI-extracted core selling points with audience
 * insights and emotional appeal annotations. Supports priority ordering.
 */
export function SellingPointsPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const data = useQuery({
    queryKey: ["ad-selling-points", projectId],
    queryFn: () =>
      api<{ sellingPoints: SellingPoint[] }>(
        `/api/projects/${projectId}/workspaces/selling_points/versions`,
      ),
  });

  const items = (data.data?.sellingPoints ?? []).sort((a, b) => a.priority - b.priority);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Target size={16} className="text-zinc-400" />
        <h2 className="text-sm font-medium text-white">{t.adSellingPoints}</h2>
        <span className="text-xs text-zinc-500">{t.adSellingPoints_desc}</span>
      </div>

      {data.isLoading ? (
        <div className="panel p-4 text-sm text-zinc-500">{t.loading}</div>
      ) : items.length === 0 ? (
        <div className="panel space-y-3 p-4">
          <p className="text-sm text-zinc-500">{t.empty}</p>
          <CreativeDocumentGenerateButton
            projectId={projectId}
            target="skeleton"
            label={t.adExtractSellingPoints}
          />
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((point, index) => (
            <div key={point.id} className="panel result-surface result-structured p-3">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent-soft text-xs font-medium text-accent-fg">
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2">
                    <h3 className="font-medium text-white">{point.title}</h3>
                    <StateChip state={point.state} />
                  </div>
                  {point.description && (
                    <p className="text-xs leading-5 text-zinc-400">{point.description}</p>
                  )}
                  <div className="flex flex-wrap gap-2 pt-1">
                    {point.audience && (
                      <span className="chip bg-zinc-800 text-zinc-400">
                        {t.adTargetAudience}: {point.audience}
                      </span>
                    )}
                    {point.emotionalAppeal && (
                      <span className="chip bg-zinc-800 text-zinc-400">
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
