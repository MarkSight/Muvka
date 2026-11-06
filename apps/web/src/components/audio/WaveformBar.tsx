"use client";

/**
 * 音频波形条（D-1216、D-1221、DESIGN §7.7 / §7.9）。
 *
 * 视觉规范：
 * - SVG 柱宽 2 间隙 1，高度 32，颜色 `--mal-kind-audio`；已播放 100% / 未播放 40% 透明度。
 * - 片段与选区：kind 色 24% 填充、左侧 2px 实色边，选中 `--mal-accent` 描边；被删除区间 `--mal-status-danger-soft`。
 * - 播放头：1px `--mal-status-running`；`prefers-reduced-motion` 时按秒跳动。
 * - 峰值加载 200ms 后显示 spinner；峰值失败退回原生 `<audio controls>` 控件并禁用拖拽。
 * - 键盘步进：←/→ 10ms、Shift + ←/→ 100ms。
 */
import { Loader2 } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

export interface WaveformSegment {
  id?: string;
  kind: "clip" | "silence";
  startMs?: number;
  endMs?: number;
  durationMs?: number;
}

export interface WaveformBarProps {
  /** 每桶 [min, max] 交错，量化到 -127～127。 */
  peaks?: number[] | null;
  /** 音频总时长，毫秒。 */
  durationMs: number;
  /** 当前播放时刻，毫秒。 */
  currentTimeMs?: number;
  /** 裁剪起点，毫秒。 */
  clipStartMs?: number;
  /** 裁剪终点，毫秒。 */
  clipEndMs?: number;
  /** 选区 [startMs, endMs]，选区用于删除或插入停顿。 */
  selection?: { startMs: number; endMs: number } | null;
  /** 已删除区间列表（用于以 danger-soft 覆盖显示）。 */
  deletedRanges?: Array<{ startMs: number; endMs: number }>;
  /** 裁剪区间变更回调。 */
  onClipChange?: (startMs: number, endMs: number) => void;
  /** 选区变更回调。 */
  onSelectionChange?: (selection: { startMs: number; endMs: number } | null) => void;
  /** 进度寻道点击回调。 */
  onSeek?: (timeMs: number) => void;
  /** 峰值加载中。 */
  loading?: boolean;
  /** 峰值加载失败。 */
  peaksFailed?: boolean;
  /** 原生音频源路径（峰值失败时退回播放）。 */
  audioSrc?: string | null;
  /** 禁用操作。 */
  disabled?: boolean;
  className?: string;
}

export function WaveformBar({
  peaks,
  durationMs,
  currentTimeMs = 0,
  clipStartMs = 0,
  clipEndMs,
  selection,
  deletedRanges = [],
  onClipChange,
  onSelectionChange,
  onSeek,
  loading = false,
  peaksFailed = false,
  audioSrc,
  disabled = false,
  className = "",
}: WaveformBarProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const effectiveEndMs = clipEndMs ?? durationMs;
  const [debouncedLoading, setDebouncedLoading] = useState(false);
  const [draggingHandle, setDraggingHandle] = useState<"start" | "end" | null>(null);

  // 加载态 200ms 防抖，避免快速响应时界面闪烁
  useEffect(() => {
    if (!loading) {
      setDebouncedLoading(false);
      return;
    }
    const timer = setTimeout(() => setDebouncedLoading(true), 200);
    return () => clearTimeout(timer);
  }, [loading]);

  // 动效减弱检测：prefers-reduced-motion 时按秒跳动
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setPrefersReducedMotion(mq.matches);
    const handler = (event: MediaQueryListEvent) => setPrefersReducedMotion(event.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const effectivePlayheadMs = useMemo(() => {
    if (!prefersReducedMotion) return currentTimeMs;
    return Math.floor(currentTimeMs / 1000) * 1000;
  }, [currentTimeMs, prefersReducedMotion]);

  // 峰值失败或无数据且显式声明失败时，退回原生音频控件，并禁用拖拽剪辑
  if (peaksFailed || (!peaks && !loading && !debouncedLoading && audioSrc)) {
    return (
      <div
        className={`flex h-8 w-full items-center rounded-lg border border-border bg-panel px-1 ${className}`}
      >
        {audioSrc ? (
          <audio controls src={audioSrc} className="h-7 w-full" preload="metadata">
            <track kind="captions" />
          </audio>
        ) : (
          <div className="flex h-full w-full items-center justify-center text-11 text-fg-muted">
            Waveform unavailable
          </div>
        )}
      </div>
    );
  }

  // 键盘步进调整裁剪把手：ArrowLeft/Right 10ms，Shift 100ms
  const handleKeyDown = (handle: "start" | "end", event: React.KeyboardEvent) => {
    if (disabled || !onClipChange) return;
    const step = event.shiftKey ? 100 : 10;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (handle === "start") {
        const next = Math.max(0, clipStartMs - step);
        onClipChange(next, effectiveEndMs);
      } else {
        const next = Math.max(clipStartMs + 10, effectiveEndMs - step);
        onClipChange(clipStartMs, next);
      }
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      if (handle === "start") {
        const next = Math.min(effectiveEndMs - 10, clipStartMs + step);
        onClipChange(next, effectiveEndMs);
      } else {
        const next = Math.min(durationMs, effectiveEndMs + step);
        onClipChange(clipStartMs, next);
      }
    }
  };

  // 鼠标拖动处理把手
  const handlePointerDown = (handle: "start" | "end", event: React.PointerEvent) => {
    if (disabled || !onClipChange) return;
    event.preventDefault();
    event.stopPropagation();
    setDraggingHandle(handle);

    const onPointerMove = (e: PointerEvent) => {
      if (!containerRef.current || durationMs <= 0) return;
      const rect = containerRef.current.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const targetMs = Math.round(ratio * durationMs);

      if (handle === "start") {
        const bounded = Math.max(0, Math.min(effectiveEndMs - 10, targetMs));
        onClipChange(bounded, effectiveEndMs);
      } else {
        const bounded = Math.max(clipStartMs + 10, Math.min(durationMs, targetMs));
        onClipChange(clipStartMs, bounded);
      }
    };

    const onPointerUp = () => {
      setDraggingHandle(null);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  };

  // 点击波形定位播放头
  const handleWaveformClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (draggingHandle || !containerRef.current || durationMs <= 0 || !onSeek) return;
    const rect = containerRef.current.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    onSeek(Math.round(ratio * durationMs));
  };

  // 坐标百分比换算
  const startPercent = durationMs > 0 ? (clipStartMs / durationMs) * 100 : 0;
  const endPercent = durationMs > 0 ? (effectiveEndMs / durationMs) * 100 : 100;
  const playheadPercent =
    durationMs > 0 ? Math.min(100, Math.max(0, (effectivePlayheadMs / durationMs) * 100)) : 0;

  // 波形 SVG 渲染：每桶柱宽 2 间隙 1，步长 3
  const bucketCount = peaks ? Math.floor(peaks.length / 2) : 0;

  return (
    <div
      ref={containerRef}
      role="presentation"
      className={`relative h-8 w-full select-none overflow-hidden rounded-lg border border-border bg-panel ${className}`}
      onClick={handleWaveformClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          handleWaveformClick(e as unknown as React.MouseEvent<HTMLDivElement>);
        }
      }}
    >
      {/* 200ms 防抖的加载中 spinner */}
      {debouncedLoading && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-panel/60">
          <Loader2 size={14} className="animate-spin text-fg-muted" aria-hidden="true" />
        </div>
      )}

      {/* SVG 波形条 */}
      {peaks && bucketCount > 0 && (
        <svg
          data-waveform="true"
          viewBox={`0 0 ${bucketCount * 3} 32`}
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full pointer-events-none"
        >
          <title>Waveform</title>
          {Array.from({ length: bucketCount }, (_, i) => {
            const minVal = peaks[i * 2] ?? 0;
            const maxVal = peaks[i * 2 + 1] ?? 0;
            // 归一化高度，中线在 16
            const top = 16 - (maxVal / 127) * 14;
            const bottom = 16 - (minVal / 127) * 14;
            const barHeight = Math.max(1, bottom - top);
            const x = i * 3;
            const barPercent = (i / bucketCount) * 100;
            const isPlayed = barPercent <= playheadPercent;

            return (
              <rect
                key={`bar-${x}`}
                x={x}
                y={top}
                width={2}
                height={barHeight}
                rx={0.5}
                fill="var(--mal-kind-audio)"
                fillOpacity={isPlayed ? 1.0 : 0.4}
              />
            );
          })}
        </svg>
      )}

      {/* 裁剪区间激活高亮：24% kind-audio 填充，左边 2px 实色边 */}
      <div
        className="absolute top-0 bottom-0 pointer-events-none border-l-2"
        style={{
          left: `${startPercent}%`,
          width: `${Math.max(0, endPercent - startPercent)}%`,
          backgroundColor: "color-mix(in srgb, var(--mal-kind-audio) 24%, transparent)",
          borderLeftColor: "var(--mal-kind-audio)",
        }}
      />

      {/* 选区高亮：选中时 1px --mal-accent 描边 */}
      {selection && (
        <div
          data-testid="waveform-selection"
          className="absolute top-0 bottom-0 pointer-events-none ring-1 ring-inset"
          style={{
            left: `${(selection.startMs / durationMs) * 100}%`,
            width: `${((selection.endMs - selection.startMs) / durationMs) * 100}%`,
            backgroundColor: "color-mix(in srgb, var(--mal-accent) 20%, transparent)",
            boxShadow: "inset 0 0 0 1px var(--mal-accent)",
          }}
        />
      )}

      {/* 已删除区间覆盖层：以 --mal-status-danger-soft 显示 */}
      {deletedRanges.map((range) => (
        <div
          key={`deleted-${range.startMs}-${range.endMs}`}
          className="absolute top-0 bottom-0 pointer-events-none"
          style={{
            left: `${(range.startMs / durationMs) * 100}%`,
            width: `${((range.endMs - range.startMs) / durationMs) * 100}%`,
            backgroundColor: "var(--mal-status-danger-soft)",
          }}
        />
      ))}

      {/* 播放头：1px 竖线，颜色 --mal-status-running */}
      <div
        data-testid="waveform-playhead"
        className="absolute top-0 bottom-0 w-[1px] pointer-events-none z-10"
        style={{
          left: `${playheadPercent}%`,
          backgroundColor: "var(--mal-status-running)",
        }}
      />

      {/* 裁剪左把手（起点） */}
      {!disabled && onClipChange && (
        <div
          role="slider"
          tabIndex={0}
          aria-label="Trim start"
          aria-valuemin={0}
          aria-valuemax={effectiveEndMs}
          aria-valuenow={clipStartMs}
          className="absolute top-0 bottom-0 z-10 w-2 cursor-ew-resize -translate-x-1/2 flex items-center justify-center focus:outline-none focus:ring-1 focus:ring-accent"
          style={{ left: `${startPercent}%` }}
          onKeyDown={(e) => handleKeyDown("start", e)}
          onPointerDown={(e) => handlePointerDown("start", e)}
        >
          <div
            className="h-4 w-1 rounded-full bg-kind-audio"
            style={{ backgroundColor: "var(--mal-kind-audio)" }}
          />
        </div>
      )}

      {/* 裁剪右把手（终点） */}
      {!disabled && onClipChange && (
        <div
          role="slider"
          tabIndex={0}
          aria-label="Trim end"
          aria-valuemin={clipStartMs}
          aria-valuemax={durationMs}
          aria-valuenow={effectiveEndMs}
          className="absolute top-0 bottom-0 z-10 w-2 cursor-ew-resize -translate-x-1/2 flex items-center justify-center focus:outline-none focus:ring-1 focus:ring-accent"
          style={{ left: `${endPercent}%` }}
          onKeyDown={(e) => handleKeyDown("end", e)}
          onPointerDown={(e) => handlePointerDown("end", e)}
        >
          <div
            className="h-4 w-1 rounded-full bg-kind-audio"
            style={{ backgroundColor: "var(--mal-kind-audio)" }}
          />
        </div>
      )}
    </div>
  );
}
