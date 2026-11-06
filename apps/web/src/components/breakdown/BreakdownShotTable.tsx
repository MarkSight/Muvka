"use client";

/**
 * 拉片镜头表格组件（D-807）：
 * 展示镜头序号、代表帧 F0、时间区间（tabular-nums）、时长、景别、运镜、动作、台词，
 * 以及单镜视频区间播放。
 *
 * 数据通道：由 `BreakdownReport` 传入 shots 与参考视频 sourceUrl。
 * 边界：纯展示与播放触发；不直接写库。视觉未生成的格显示中性「—」加提示；
 * 台词为空时按 `dialogueState` 显示「未识别」/「无音轨」/「正在识别…」chip。
 */

import { MediaLightbox } from "@/components/MediaLightbox";
import { useI18n } from "@/lib/i18n/provider";
import { Play } from "lucide-react";
import { useState } from "react";

export interface ShotRowData {
  id: string;
  ord?: number;
  startMs: number;
  endMs: number;
  keyframeUrl?: string | null;
  visionState?: string;
  vision?: {
    shotSize?: string;
    cameraMovement?: string;
    action?: string;
    notes?: string;
  } | null;
  dialogueLines?: {
    startMs: number;
    endMs: number;
    text: string;
  }[];
  dialogue?: unknown[];
}

function formatTimestamp(ms: number): string {
  const totalSec = Math.max(0, ms) / 1000;
  const minutes = Math.floor(totalSec / 60);
  const seconds = (totalSec % 60).toFixed(1);
  const padMin = String(minutes).padStart(2, "0");
  const padSec = Number(seconds) < 10 ? `0${seconds}` : seconds;
  return `${padMin}:${padSec}`;
}

function formatDurationSec(ms: number): string {
  const sec = (Math.max(0, ms) / 1000).toFixed(1);
  return `${sec}s`;
}

export function BreakdownShotTable({
  shots,
  dialogueState = "unrecognized",
  sourceUrl,
  projectId,
}: {
  shots: ShotRowData[];
  dialogueState?: string;
  sourceUrl?: string | null;
  projectId?: string;
}) {
  const { t } = useI18n();
  const [playingShot, setPlayingShot] = useState<ShotRowData | null>(null);

  const dialogueChipText = (() => {
    switch (dialogueState) {
      case "no_audio":
        return t.breakdown_dialogueNoAudio;
      case "pending":
        return t.breakdown_dialoguePending;
      default:
        return t.breakdown_dialogueUnrecognized;
    }
  })();

  return (
    <div className="min-h-0 flex-1 overflow-hidden border border-line bg-panel">
      <div className="h-full overflow-auto">
        <table className="compact-table w-full min-w-[960px] table-fixed border-collapse text-left text-12">
          <colgroup>
            <col className="w-12" />
            <col className="w-24" />
            <col className="w-36" />
            <col className="w-20" />
            <col className="w-24" />
            <col className="w-28" />
            <col className="w-48" />
            <col />
            <col className="w-24" />
          </colgroup>
          <thead className="sticky top-0 z-sticky border-b border-line bg-panel text-fg-muted">
            <tr>
              <th className="px-2 py-2">#</th>
              <th className="px-2 py-2">{t.storyboardPanel}</th>
              <th className="px-2 py-2">{t.breakdown_field_timeRange}</th>
              <th className="px-2 py-2">{t.breakdown_field_durationMs}</th>
              <th className="px-2 py-2">{t.breakdown_field_shotSize}</th>
              <th className="px-2 py-2">{t.breakdown_field_cameraMovement}</th>
              <th className="px-2 py-2">{t.breakdown_field_action}</th>
              <th className="px-2 py-2">{t.breakdown_field_dialogue}</th>
              <th className="px-2 py-2 text-right">{t.uiActions}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {shots.map((shot, index) => {
              const lines =
                shot.dialogueLines ??
                (Array.isArray(shot.dialogue) ? (shot.dialogue as { text?: string }[]) : []);
              const dialogueText = lines
                .map((l) => (typeof l === "object" && l && "text" in l ? String(l.text) : ""))
                .filter(Boolean)
                .join(" ");

              const shotSize = shot.vision?.shotSize;
              const cameraMovement = shot.vision?.cameraMovement;
              const action = shot.vision?.action;

              const rangeText = `${formatTimestamp(shot.startMs)} - ${formatTimestamp(shot.endMs)}`;
              const durationText = formatDurationSec(shot.endMs - shot.startMs);
              const shotIndex = shot.ord != null ? shot.ord + 1 : index + 1;

              return (
                <tr key={shot.id} className="align-middle text-fg hover:bg-hover-panel">
                  <td className="px-2 py-2 text-fg-muted tabular-nums">{shotIndex}</td>
                  <td className="px-2 py-2">
                    <div className="relative flex h-12 w-20 items-center justify-center overflow-hidden rounded-lg border border-line bg-canvas">
                      {shot.keyframeUrl ? (
                        <img
                          src={shot.keyframeUrl}
                          alt={`Shot ${shotIndex}`}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <span className="text-10 text-fg-subtle">{t.empty}</span>
                      )}
                    </div>
                  </td>
                  <td className="px-2 py-2 font-mono text-11 text-fg-muted tabular-nums">
                    {rangeText}
                  </td>
                  <td className="px-2 py-2 text-fg-muted tabular-nums">{durationText}</td>
                  <td className="px-2 py-2 text-fg">
                    {shotSize && shotSize !== "uncertain" ? (
                      shotSize
                    ) : (
                      <span className="text-fg-subtle" title={t.breakdown_visionNoDescription}>
                        —
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-fg">
                    {cameraMovement && cameraMovement !== "uncertain" ? (
                      cameraMovement
                    ) : (
                      <span className="text-fg-subtle" title={t.breakdown_visionNoDescription}>
                        —
                      </span>
                    )}
                  </td>
                  <td className="truncate px-2 py-2 text-fg" title={action ?? ""}>
                    {action || "—"}
                  </td>
                  <td className="px-2 py-2">
                    {dialogueText ? (
                      <span className="line-clamp-2 text-fg">{dialogueText}</span>
                    ) : (
                      <span className="chip inline-block bg-chip text-11 text-fg-muted">
                        {dialogueChipText}
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-right">
                    {sourceUrl && (
                      <button
                        type="button"
                        onClick={() => setPlayingShot(shot)}
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-11 font-medium text-accent hover:bg-hover-panel"
                        title={t.breakdown_playShot}
                      >
                        <Play className="h-3 w-3" />
                        <span>{t.breakdown_playShot}</span>
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {playingShot && sourceUrl && (
        <MediaLightbox
          projectId={projectId}
          src={`${sourceUrl}#t=${playingShot.startMs / 1000},${playingShot.endMs / 1000}`}
          kind="video"
          ratio="16:9"
          authorizedSrc={true}
          title={`${t.breakdown_playShot} #${(playingShot.ord ?? 0) + 1} (${formatTimestamp(playingShot.startMs)} - ${formatTimestamp(playingShot.endMs)})`}
          onClose={() => setPlayingShot(null)}
        />
      )}
    </div>
  );
}
