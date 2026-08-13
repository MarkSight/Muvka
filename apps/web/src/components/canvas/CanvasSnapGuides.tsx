import type { SnapGuide } from "./canvasSnapping";

export function CanvasSnapGuides({ guides }: { guides: SnapGuide[] }) {
  if (guides.length === 0) return null;
  return (
    <svg
      data-testid="canvas-snap-guides"
      className="pointer-events-none absolute left-0 top-0 z-20 overflow-visible"
      width={1}
      height={1}
      aria-hidden="true"
    >
      {guides.map((guide) => (
        <g key={[guide.kind, guide.from.x, guide.from.y, guide.to.x, guide.to.y].join(":")}>
          <line
            x1={guide.from.x}
            y1={guide.from.y}
            x2={guide.to.x}
            y2={guide.to.y}
            stroke="currentColor"
            strokeWidth={1.5}
            strokeDasharray={guide.kind === "gap" ? "4 3" : undefined}
            className="text-accent"
          />
          {guide.label && (
            <text
              x={(guide.from.x + guide.to.x) / 2}
              y={(guide.from.y + guide.to.y) / 2}
              className="fill-current text-[10px] text-accent"
              textAnchor="middle"
            >
              {guide.label}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}
