"use client";

/**
 * 参考拉片应用到分镜建议的对话框（D-807）：
 * 选择剧集、按序对齐分镜与拉片镜头、勾选要建议的字段（景别/运镜/时长），提交批量建立建议。
 *
 * 数据通道：拉片详情页或报告组件 → 本组件 → `applyBreakdown` →
 * `/api/projects/[projectId]/breakdowns/[breakdownId]/apply`。
 * 约束：视觉模型不可用或全镜无视觉说明时，景别与运镜禁用并说明原因；
 * 每行可独立改选对应镜头或选择「不使用」。
 */

import { EpisodeSelect } from "@/components/EpisodeSelect";
import { useModalDialog } from "@/components/useModalDialog";
import { api } from "@/lib/api";
import {
  type ApplyBreakdownInput,
  type SuggestionField,
  applyBreakdown,
} from "@/lib/client/referenceBreakdowns";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useState } from "react";

interface StoryboardOption {
  id: string;
  sceneNo: number;
  order: number;
  shotSize?: string;
  cameraMovement?: string;
  durationSec?: number;
}

interface EpisodeItem {
  id: string;
  episode: number;
  name: string;
}

export function BreakdownApplyDialog({
  projectId,
  breakdownId,
  shots,
  isOpen,
  onClose,
  onApplied,
}: {
  projectId: string;
  breakdownId: string;
  shots: {
    id: string;
    ord?: number;
    startMs: number;
    endMs: number;
    vision?: { shotSize?: string; cameraMovement?: string } | null;
  }[];
  isOpen: boolean;
  onClose: () => void;
  onApplied?: (count: number, episodeId: string) => void;
}) {
  const { t } = useI18n();
  const titleId = useId();

  const episodesQ = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeItem[] }>(`/api/projects/${projectId}/episodes`),
    enabled: isOpen,
  });

  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string>("");

  useEffect(() => {
    if (episodesQ.data?.episodes?.length && !selectedEpisodeId) {
      const first = episodesQ.data.episodes[0];
      if (first) {
        setSelectedEpisodeId(first.id);
      }
    }
  }, [episodesQ.data, selectedEpisodeId]);

  const storyboardsQ = useQuery({
    queryKey: ["storyboards", projectId, selectedEpisodeId],
    queryFn: () =>
      api<{ storyboards: StoryboardOption[] }>(
        `/api/projects/${projectId}/storyboards?scriptEpisodeId=${selectedEpisodeId}`,
      ),
    enabled: isOpen && !!selectedEpisodeId,
  });

  const storyboards = storyboardsQ.data?.storyboards ?? [];

  // 映射状态：storyboardId -> shotId | "none"
  const [mapping, setMapping] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!storyboards.length || !shots.length) return;
    const initial: Record<string, string> = {};
    const sorted = [...storyboards].sort((a, b) => a.order - b.order);
    sorted.forEach((sb, idx) => {
      const matchedShot = shots[idx];
      if (matchedShot) {
        initial[sb.id] = matchedShot.id;
      } else {
        initial[sb.id] = "none";
      }
    });
    setMapping(initial);
  }, [storyboards, shots]);

  // 视觉是否有产出
  const hasVisionAvailable = shots.some((s) => s.vision?.shotSize || s.vision?.cameraMovement);

  // 字段勾选状态
  const [fields, setFields] = useState<SuggestionField[]>(() =>
    hasVisionAvailable ? ["shotSize", "cameraMovement", "durationSec"] : ["durationSec"],
  );

  useEffect(() => {
    if (!hasVisionAvailable) {
      setFields(["durationSec"]);
    }
  }, [hasVisionAvailable]);

  const toggleField = (field: SuggestionField) => {
    setFields((prev) =>
      prev.includes(field) ? prev.filter((f) => f !== field) : [...prev, field],
    );
  };

  const validMappings = Object.entries(mapping)
    .filter(([_, shotId]) => shotId && shotId !== "none")
    .map(([storyboardId, shotId]) => ({ storyboardId, shotId }));

  const [successInfo, setSuccessInfo] = useState<{
    count: number;
    episodeId: string;
  } | null>(null);

  const applyMutation = useMutation({
    mutationFn: async () => {
      if (!selectedEpisodeId || validMappings.length === 0 || fields.length === 0) return;
      const input: ApplyBreakdownInput = {
        scriptEpisodeId: selectedEpisodeId,
        mapping: validMappings,
        fields,
      };
      return applyBreakdown(projectId, breakdownId, input);
    },
    onSuccess: (res) => {
      if (!res) return;
      const count = res.created + res.superseded;
      setSuccessInfo({ count, episodeId: selectedEpisodeId });
      onApplied?.(count, selectedEpisodeId);
    },
  });

  const dialogRef = useModalDialog(isOpen, () => {
    setSuccessInfo(null);
    onClose();
  });

  if (!isOpen) return null;

  return (
    <dialog
      ref={dialogRef}
      className="modal-surface w-full max-w-2xl rounded-xl border border-line bg-panel p-6 text-fg backdrop:bg-black/50"
      aria-labelledby={titleId}
    >
      <div className="flex items-center justify-between border-b border-line pb-4">
        <h2 id={titleId} className="text-16 font-semibold">
          {t.breakdown_applyTitle}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1 text-fg-muted hover:bg-hover-panel hover:text-fg"
          aria-label={t.cancel}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {successInfo ? (
        <div className="space-y-4 py-6 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[var(--mal-accent-soft)] text-[var(--mal-accent-fg)]">
            <Check className="h-6 w-6" />
          </div>
          <p className="text-14 font-medium">{t.breakdown_applySuccess}</p>
          <div className="flex justify-center gap-3 pt-2">
            <Link
              href={`/p/${projectId}/production?episodeId=${successInfo.episodeId}`}
              className="button-primary inline-flex items-center gap-1.5 px-4 py-2 text-13 font-medium"
            >
              {t.breakdown_viewStoryboard}
            </Link>
            <button type="button" onClick={onClose} className="button-secondary px-4 py-2 text-13">
              {t.close}
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-5 py-4">
          {/* 选择剧集 */}
          <div className="space-y-1.5">
            <span className="block text-12 font-medium text-fg-muted">
              {t.breakdown_selectEpisode}
            </span>
            <EpisodeSelect
              episodes={episodesQ.data?.episodes ?? []}
              value={selectedEpisodeId}
              onChange={setSelectedEpisodeId}
              ariaLabel={t.breakdown_selectEpisode}
              loading={episodesQ.isLoading}
            />
          </div>

          {/* 建议字段勾选 */}
          <div className="space-y-2">
            <span className="block text-12 font-medium text-fg-muted">
              {t.breakdown_selectFields}
            </span>
            <div className="flex flex-wrap items-center gap-4 text-13">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={fields.includes("shotSize")}
                  onChange={() => toggleField("shotSize")}
                  disabled={!hasVisionAvailable}
                  className="h-4 w-4 accent-accent"
                />
                <span className={!hasVisionAvailable ? "text-fg-subtle" : ""}>
                  {t.breakdown_field_shotSize}
                </span>
              </label>

              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={fields.includes("cameraMovement")}
                  onChange={() => toggleField("cameraMovement")}
                  disabled={!hasVisionAvailable}
                  className="h-4 w-4 accent-accent"
                />
                <span className={!hasVisionAvailable ? "text-fg-subtle" : ""}>
                  {t.breakdown_field_cameraMovement}
                </span>
              </label>

              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={fields.includes("durationSec")}
                  onChange={() => toggleField("durationSec")}
                  className="h-4 w-4 accent-accent"
                />
                <span>{t.breakdown_field_durationMs}</span>
              </label>
            </div>
            {!hasVisionAvailable && (
              <p className="text-11 text-fg-subtle">{t.breakdown_visionUnavailableFields}</p>
            )}
          </div>

          {/* 映射列表 */}
          <div className="space-y-2">
            <span className="block text-12 font-medium text-fg-muted">
              {t.breakdown_mappingTable}
            </span>
            <div className="max-h-60 overflow-y-auto rounded-lg border border-line bg-canvas p-2">
              <table className="w-full text-left text-12">
                <thead>
                  <tr className="border-b border-line text-fg-muted">
                    <th className="pb-1.5 font-medium">{t.storyboardPanel}</th>
                    <th className="pb-1.5 font-medium">{t.breakdown_entryLink}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {storyboards.map((sb) => {
                    const currentShotId = mapping[sb.id] ?? "none";
                    return (
                      <tr key={sb.id} className="py-1">
                        <td className="py-1.5 font-medium">
                          {sb.sceneNo}-{sb.order + 1}
                        </td>
                        <td className="py-1.5">
                          <select
                            value={currentShotId}
                            onChange={(e) =>
                              setMapping((prev) => ({
                                ...prev,
                                [sb.id]: e.target.value,
                              }))
                            }
                            className="input w-full max-w-xs text-12 py-1"
                          >
                            <option value="none">{t.breakdown_unused}</option>
                            {shots.map((shot, idx) => (
                              <option key={shot.id} value={shot.id}>
                                #{shot.ord != null ? shot.ord + 1 : idx + 1} (
                                {((shot.endMs - shot.startMs) / 1000).toFixed(1)}s
                                {shot.vision?.shotSize ? ` · ${shot.vision.shotSize}` : ""})
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* 错误显示 */}
          {applyMutation.isError && (
            <p className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg">
              {(applyMutation.error as Error).message}
            </p>
          )}

          {/* 底部按钮 */}
          <div className="flex items-center justify-end gap-3 pt-4 border-t border-line">
            <button type="button" onClick={onClose} className="button-secondary px-4 py-2 text-13">
              {t.cancel}
            </button>
            <button
              type="button"
              disabled={
                validMappings.length === 0 || fields.length === 0 || applyMutation.isPending
              }
              onClick={() => applyMutation.mutate()}
              className="button-primary px-4 py-2 text-13 font-medium disabled:opacity-50"
            >
              {interpolateMessage(t.breakdown_applySubmit, {
                count: validMappings.length,
              })}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
