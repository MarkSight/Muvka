"use client";

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MediaPreview } from "@/components/MediaPreview";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { Lightbulb } from "lucide-react";

interface ConceptItem {
  id: string;
  title: string;
  visualTone: string;
  narrativeDirection: string;
  description: string;
  referenceImagePath: string | null;
  state: string;
}

/**
 * Campaign concept board — mood-board style display of creative concepts
 * with visual tone, narrative direction and reference imagery.
 */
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
        <Lightbulb size={16} className="text-zinc-400" />
        <h2 className="text-sm font-medium text-white">{t.adCampaignConcept}</h2>
        <span className="text-xs text-zinc-500">{t.adCampaignConcept_desc}</span>
      </div>

      {data.isLoading ? (
        <div className="panel p-4 text-sm text-zinc-500">{t.loading}</div>
      ) : items.length === 0 ? (
        <div className="panel space-y-3 p-4">
          <p className="text-sm text-zinc-500">{t.empty}</p>
          <CreativeDocumentGenerateButton
            projectId={projectId}
            target="strategy"
            label={t.adGenerateConcept}
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {items.map((concept) => (
            <div
              key={concept.id}
              className="panel result-surface result-structured flex flex-col overflow-hidden"
            >
              {concept.referenceImagePath && (
                <div className="border-b border-edge">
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
                <h3 className="font-medium text-white">{concept.title}</h3>
                {concept.description && (
                  <p className="line-clamp-3 text-xs leading-5 text-zinc-400">
                    {concept.description}
                  </p>
                )}
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {concept.visualTone && (
                    <span className="chip bg-zinc-800 text-zinc-400">
                      {t.adVisualTone}: {concept.visualTone}
                    </span>
                  )}
                  {concept.narrativeDirection && (
                    <span className="chip bg-zinc-800 text-zinc-400">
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
