"use client";

import { StateChip } from "@/components/StateChip";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { Monitor } from "lucide-react";

interface ChannelVariant {
  id: string;
  platform: string;
  aspectRatio: string;
  durationSec: number;
  renderState: string;
  outputPath: string | null;
}

/**
 * Channel variant matrix — displays the multi-platform spec matrix
 * (platform x aspect ratio x duration) with per-variant render status.
 */
export function ChannelVariantMatrix({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const data = useQuery({
    queryKey: ["ad-channel-variants", projectId],
    queryFn: () =>
      api<{ variants: ChannelVariant[] }>(
        `/api/projects/${projectId}/workspaces/channel_variants/versions`,
      ),
  });

  const items = data.data?.variants ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Monitor size={16} className="text-zinc-400" />
        <h2 className="text-sm font-medium text-white">{t.adChannelVariants}</h2>
        <span className="text-xs text-zinc-500">{t.adChannelVariants_desc}</span>
      </div>

      {data.isLoading ? (
        <div className="panel p-4 text-sm text-zinc-500">{t.loading}</div>
      ) : items.length === 0 ? (
        <div className="panel space-y-3 p-4">
          <p className="text-sm text-zinc-500">{t.empty}</p>
          <p className="text-xs text-zinc-600">{t.adChannelVariants_desc}</p>
        </div>
      ) : (
        <div className="overflow-hidden border border-edge bg-panel">
          <table className="compact-table w-full border-collapse text-left text-xs">
            <thead className="bg-zinc-950 text-zinc-400">
              <tr className="border-b border-edge">
                <th className="px-3 py-2 font-medium">{t.adPlatform}</th>
                <th className="px-3 py-2 font-medium">{t.adAspectRatio}</th>
                <th className="px-3 py-2 font-medium">{t.adDuration}</th>
                <th className="px-3 py-2 font-medium">{t.adRenderState}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-edge">
              {items.map((variant) => (
                <tr key={variant.id} className="text-zinc-300">
                  <td className="px-3 py-2">
                    <span className="chip bg-zinc-800 text-zinc-300">{variant.platform}</span>
                  </td>
                  <td className="px-3 py-2 text-zinc-400">{variant.aspectRatio}</td>
                  <td className="px-3 py-2 text-zinc-400">{variant.durationSec}s</td>
                  <td className="px-3 py-2">
                    <StateChip state={variant.renderState} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
