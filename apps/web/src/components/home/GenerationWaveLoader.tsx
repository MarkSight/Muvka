"use client";

/**
 * 生成中的波形加载动画（纯展示，整棵树 `aria-hidden`）：四条中性波形带。
 *
 * owner：这个 loader 的 UI owner；几何在文件里算好，动画全在 creationHome.css
 * （`.generation-wave-*`）。`CreationCandidateCard` 在候选生成中时用它替代媒体类型图标。
 * 几何：`crestPath` 画两条视口宽的波峰线（每段周期都整除视口），`bodyPath` 向下封口成带；
 * 路径在模块加载时算一次，渲染时不再计算。
 * 动画约束：漂移挂在双倍画框宽的 HTML span 上，SVG 本身静止，避免 SVG 百分比变换冻结。
 * `prefers-reduced-motion` 下停止漂移；状态文字由候选卡播报。
 */

/** 一条波形带的几何参数：基线、振幅与周期都用 viewBox 单位（100×100）。 */
interface WaveBand {
  baseline: number;
  amplitude: number;
  period: number;
}

const VIEWBOX_SIZE = 100;
// 每条带画两个视口宽，漂移正好一个视口；周期都整除视口，循环回到完全相同的帧。
const WAVE_SPAN = VIEWBOX_SIZE * 2;
// 带子封口到 viewBox 之下，画框底边不会露出空隙。
const WAVE_FLOOR = VIEWBOX_SIZE + 10;

const WAVE_BANDS: readonly WaveBand[] = [
  { baseline: 50, amplitude: 9, period: 100 },
  { baseline: 59, amplitude: 7, period: 50 },
  { baseline: 68, amplitude: 6, period: 100 },
  { baseline: 79, amplitude: 4, period: 25 },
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

/** 把波峰线向下封口成实心带，底边落在 `WAVE_FLOOR`。 */
function bodyPath(band: WaveBand): string {
  return `${crestPath(band)} L${WAVE_SPAN} ${WAVE_FLOOR} L0 ${WAVE_FLOOR}Z`;
}

/** 四条带的路径在模块加载时算好；渲染时只做 `map`，不做几何计算。 */
const WAVE_GEOMETRY = WAVE_BANDS.map((band) => ({
  crest: crestPath(band),
  body: bodyPath(band),
}));

/**
 * 生成中的波形 loader。整棵 SVG 是装饰性的（`aria-hidden`），生成状态由候选卡片自己播报。
 * `className` 会追加到外层 span 上（调用方用来调尺寸/位置）。
 */
export function GenerationWaveLoader({ className }: { className?: string }) {
  return (
    <span
      className={className ? `generation-wave-loader ${className}` : "generation-wave-loader"}
      data-generation-wave-loader="true"
      aria-hidden="true"
    >
      {/* 双倍宽容器承载完整两周期，向左漂移半个容器宽后循环，接缝仍是同一帧。 */}
      <span className="generation-wave-drift">
        <svg
          className="generation-wave-loader-svg"
          viewBox={`0 0 ${WAVE_SPAN} ${VIEWBOX_SIZE}`}
          preserveAspectRatio="none"
          focusable="false"
          aria-hidden="true"
        >
          {WAVE_GEOMETRY.map((band, index) => (
            <g
              // biome-ignore lint/suspicious/noArrayIndexKey: static, never-reordered band list
              key={index}
              className="generation-wave-band"
              data-band={index + 1}
            >
              <path className="generation-wave-body" d={band.body} />
              <path className="generation-wave-crest" d={band.crest} />
            </g>
          ))}
        </svg>
      </span>
    </span>
  );
}
