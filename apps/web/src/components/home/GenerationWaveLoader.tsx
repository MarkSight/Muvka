"use client";

import { useId } from "react";

type WaveTone = "accent" | "warm" | "cool";

interface WaveBand {
  tone: WaveTone;
  baseline: number;
  amplitude: number;
  period: number;
}

const VIEWBOX_SIZE = 100;
// Each band is drawn two viewports wide and drifts by exactly one viewport
// width; every period divides the viewport, so the loop restarts on an
// identical frame.
const WAVE_SPAN = VIEWBOX_SIZE * 2;
// Bands close below the viewBox so one swelling upward never uncovers the
// frame's bottom edge.
const WAVE_FLOOR = VIEWBOX_SIZE + 10;

const WAVE_TONES: readonly WaveTone[] = ["accent", "warm", "cool"];

const WAVE_BANDS: readonly WaveBand[] = [
  { tone: "cool", baseline: 50, amplitude: 9, period: 100 },
  { tone: "accent", baseline: 59, amplitude: 7, period: 50 },
  { tone: "warm", baseline: 68, amplitude: 6, period: 100 },
  { tone: "accent", baseline: 79, amplitude: 4, period: 25 },
];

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

function bodyPath(band: WaveBand): string {
  return `${crestPath(band)} L${WAVE_SPAN} ${WAVE_FLOOR} L0 ${WAVE_FLOOR}Z`;
}

const WAVE_GEOMETRY = WAVE_BANDS.map((band) => ({
  tone: band.tone,
  crest: crestPath(band),
  body: bodyPath(band),
}));

export function GenerationWaveLoader({ className }: { className?: string }) {
  const gradientPrefix = `generation-wave-${useId().replace(/[^\w-]/g, "")}`;

  return (
    <span
      className={className ? `generation-wave-loader ${className}` : "generation-wave-loader"}
      data-generation-wave-loader="true"
      aria-hidden="true"
    >
      {/* preserveAspectRatio="none" stretches the 100x100 scene to whatever box
          the candidate frame currently is, so the bands always span it edge to
          edge instead of letterboxing at one fixed aspect ratio. */}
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
