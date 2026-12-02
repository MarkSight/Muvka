"use client";

/**
 * 拉片镜头清单组件（D-807）：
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
    <div className="reference-shot-desk">
      <ol className="reference-shot-list" aria-label={t.storyboardPanel}>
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
            <li key={shot.id} className="reference-shot">
              <div className="reference-shot-frame">
                {shot.keyframeUrl ? (
                  <img src={shot.keyframeUrl} alt={`${t.storyboardPanel} ${shotIndex}`} />
                ) : (
                  <span>{t.empty}</span>
                )}
                <span className="reference-shot-number">#{shotIndex}</span>
              </div>
              <div className="reference-shot-copy">
                <div className="reference-shot-timing">
                  <span title={t.breakdown_field_timeRange}>{rangeText}</span>
                  <span title={t.breakdown_field_durationMs}>{durationText}</span>
                </div>
                <dl>
                  <div>
                    <dt>{t.breakdown_field_shotSize}</dt>
                    <dd>{shotSize && shotSize !== "uncertain" ? shotSize : "—"}</dd>
                  </div>
                  <div>
                    <dt>{t.breakdown_field_cameraMovement}</dt>
                    <dd>
                      {cameraMovement && cameraMovement !== "uncertain" ? cameraMovement : "—"}
                    </dd>
                  </div>
                  <div className="reference-shot-line">
                    <dt>{t.breakdown_field_action}</dt>
                    <dd>{action || "—"}</dd>
                  </div>
                  <div className="reference-shot-line">
                    <dt>{t.breakdown_field_dialogue}</dt>
                    <dd>{dialogueText || dialogueChipText}</dd>
                  </div>
                </dl>
                {sourceUrl && (
                  <button type="button" className="btn-ghost" onClick={() => setPlayingShot(shot)}>
                    <Play size={14} aria-hidden="true" /> {t.breakdown_playShot}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ol>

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
