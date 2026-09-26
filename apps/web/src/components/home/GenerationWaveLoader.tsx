"use client";

/**
 * 生成中的波形加载动画（纯展示，整棵树 `aria-hidden`）：四条波形带 + 三段色调渐变。
 *
 * owner：这个 loader 的 UI owner；几何在文件里算好，动画全在 creationHome.css
 * （`.generation-wave-*`）。`CreationCandidateCard` 在候选生成中时用它替代媒体类型图标。
 * 几何：`crestPath` 画两条视口宽的波峰线（每段周期都整除视口），`bodyPath` 向下封口成带；
 * 路径在模块加载时算一次，渲染时不再计算。
 * 动画约束（D-015）：常驻动画只用 transform/opacity。漂移刻意用 px 位移而不是百分比——
 * 2026-09-25 实测 `transform-box: fill-box` + 百分比变换会让本仓库 Chromium 里的 SVG 动画
 * 冻结（`animation-play-state` 仍是 running，矩阵输出不变），已回退到 px。
 * `prefers-reduced-motion` 下漂移与膨胀都停掉，只留一条 opacity 呼吸，这些都在 CSS 里。
 */

import { useId } from "react";

/** 波形色调，对应渐变与带状元素上的 `data-tone`。 */
type WaveTone = "accent" | "warm" | "cool";

/** 一条波形带的几何参数：基线、振幅与周期都用 viewBox 单位（100×100）。 */
interface WaveBand {
  tone: WaveTone;
  baseline: number;
  amplitude: number;
  period: number;
}

const VIEWBOX_SIZE = 100;
// 每条带画两个视口宽，漂移正好一个视口；周期都整除视口，循环回到完全相同的帧。
const WAVE_SPAN = VIEWBOX_SIZE * 2;
// 带子封口到 viewBox 之下，这样向上膨胀的那条也不会露出画框底边。
const WAVE_FLOOR = VIEWBOX_SIZE + 10;

const WAVE_TONES: readonly WaveTone[] = ["accent", "warm", "cool"];

const WAVE_BANDS: readonly WaveBand[] = [
  { tone: "cool", baseline: 50, amplitude: 9, period: 100 },
  { tone: "accent", baseline: 59, amplitude: 7, period: 50 },
  { tone: "warm", baseline: 68, amplitude: 6, period: 100 },
  { tone: "accent", baseline: 79, amplitude: 4, period: 25 },
];

/**
 * 一条带的波峰路径：先一个二次贝塞尔起峰，再用 `T` 平滑续到 `WAVE_SPAN`。
 * 返回值是 SVG path 的 `d` 字符串，坐标单位与 viewBox 一致。
 */
function crestPath({ baseline, amplitude, period }: WaveBand): string {
  const half = period / 2;
  const segments = [
    `M0 ${baseline}`,
    `Q${half / 2} ${baseline - amplitude * 2} ${half} ${baseline}`,
  ];
  for (let x = period; x <= WAVE_SPAN; x += half) {
    segments.push(`T${x} ${baseline}`);
  }
  return segments.join(" ");
}

/** 把波峰线向下封口成实心带（供渐变填充），底边落在 `WAVE_FLOOR`。 */
function bodyPath(band: WaveBand): string {
  return `${crestPath(band)} L${WAVE_SPAN} ${WAVE_FLOOR} L0 ${WAVE_FLOOR}Z`;
}

/** 四条带的路径在模块加载时算好；渲染时只做 `map`，不做几何计算。 */
const WAVE_GEOMETRY = WAVE_BANDS.map((band) => ({
  tone: band.tone,
  crest: crestPath(band),
  body: bodyPath(band),
}));

/**
 * 生成中的波形 loader。整棵 SVG 是装饰性的（`aria-hidden`），生成状态由候选卡片自己播报。
 * `className` 会追加到外层 span 上（调用方用来调尺寸/位置）。
 */
export function GenerationWaveLoader({ className }: { className?: string }) {
  const gradientPrefix = `generation-wave-${useId().replace(/[^\w-]/g, "")}`;

  return (
    <span
      className={className ? `generation-wave-loader ${className}` : "generation-wave-loader"}
      data-generation-wave-loader="true"
      aria-hidden="true"
    >
      {/* `preserveAspectRatio="none"` 把 100×100 的画布拉伸到候选框当前的任意比例，
          带子因此总是铺满整框，而不是固定比例下留黑边。 */}
      <svg
        className="generation-wave-loader-svg"
        viewBox={`0 0 ${VIEWBOX_SIZE} ${VIEWBOX_SIZE}`}
        preserveAspectRatio="none"
        focusable="false"
        aria-hidden="true"
      >
        <defs>
          {WAVE_TONES.map((tone) => (
            <linearGradient
              key={tone}
              id={`${gradientPrefix}-${tone}`}
              className="generation-wave-gradient"
              data-tone={tone}
              x1="0"
              y1="0"
              x2="0"
              y2="1"
            >
              <stop offset="0" className="generation-wave-stop" data-stop="crest" />
              <stop offset="1" className="generation-wave-stop" data-stop="base" />
            </linearGradient>
          ))}
        </defs>
        {WAVE_GEOMETRY.map((band, index) => (
          <g
            // biome-ignore lint/suspicious/noArrayIndexKey: static, never-reordered band list
            key={index}
            className="generation-wave-band"
            data-band={index + 1}
            data-tone={band.tone}
          >
            <g className="generation-wave-drift">
              <path
                className="generation-wave-body"
                d={band.body}
                fill={`url(#${gradientPrefix}-${band.tone})`}
              />
              <path className="generation-wave-crest" d={band.crest} />
            </g>
          </g>
        ))}
      </svg>
    </span>
  );
}
