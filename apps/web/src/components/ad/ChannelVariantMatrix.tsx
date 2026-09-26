/**
 * 渠道矩阵：按平台 × 画幅 × 时长列出多平台投放规格，每行带渲染状态。
 *
 * UI owner：广告生产页的「渠道变体」页签（`app/p/[projectId]/production/page.tsx`）。
 * 数据来源：只读 `/api/projects/<项目 id>/workspaces/channel_variants/versions`，取响应里的
 * `variants`；字段缺失按空列表处理，请求失败走错误态提示与重试按钮，不再落成空态。
 * 渲染状态：loading、error、empty、表格四态；没有生成入口——变体由生产流程产生。
 * 响应式：表格放在 `overflow-hidden` 容器里，不做断点分叉（窄屏靠列少而不靠换行）。
 * 无动画。
 */
"use client";

import { StateChip } from "@/components/StateChip";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { Monitor } from "lucide-react";

/** 一条渠道变体；`durationSec` 单位秒，`outputPath` 为 null 表示还没渲染出文件。 */
interface ChannelVariant {
  id: string;
  platform: string;
  aspectRatio: string;
  /** 成片时长，单位秒；展示时补 `s`。 */
  durationSec: number;
  renderState: string;
  outputPath: string | null;
}

/** 渠道规格矩阵；`projectId` 参与查询键，切项目即换缓存。 */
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
      ) : data.isError ? (
        <div className="panel flex items-center justify-between gap-2 p-4">
          <span className="text-sm text-status-danger-fg">{t.operationFailed}</span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => void data.refetch()}>
            {t.retry}
          </button>
        </div>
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
