"use client";

import { LightingControl } from "@/components/LightingControl";
import {
  canvasModelReference,
  parseCanvasModel,
} from "@/components/canvas/CanvasGenerationControls";
/**
 * 图像精修工作台对话框：局部重绘 / 标记重绘 / 光影重生成 / 宫格切分四个模式共用一个外壳（D-716）。
 *
 * 数据通道：`GET .../media-candidates/<id>/refine-options`（来源与能力，随所选模型重取）→ 本组件；
 * 提交走 `POST .../refine`（multipart：`spec` + 蒙版 / 标记层 PNG）或 `POST .../grid-split`（JSON）。
 * 提交只是入队，成功后失效任务查询、给轻提示并关闭；候选出现在条里由任务完成后的列表失效完成。
 * 边界：只渲染服务端 `available` 的模式（能力不在这里猜）；蒙版 / 标记层导出尺寸等于原图像素，
 * 显示按 CSS 缩放；笔迹以向量记录（可撤销），导出时才光栅化。不持久化任何草稿。
 * 状态集合：能力加载中（骨架）、无可用模型（空态 + 去设置）、来源不可用（所有模式禁用）、
 * 提交中、提交失败（诊断码文案内联）。
 * 响应式：≥768 左舞台右参数栏（320px）；窄屏舞台在上、参数在下，满宽。
 * Dark / Light：外壳只用语义 token；舞台叠加层用 D-007 固定的媒体 token，两模式同值。
 * 外框 `min(1040px, 100vw − 32px)` 是 §5.6 例外（精修工作台，登记见 DESIGN §5.6）。动画：无。
 */
import {
  type GridAssignmentDraft,
  type RefineDialogMode,
  type RefineOptions,
  buildGridSplitBody,
  buildRefineSpec,
  canSubmitRefine,
  defaultGridLayout,
  gridCellKey,
  lightingWithPreset,
  maskAlphaToGray,
  needsWholeImageNote,
  pointerToImagePoint,
  refineSubmitLabelKey,
  refineViewState,
} from "@/components/imageRefineModel";
import { ModelPicker } from "@/components/settings/ModelPicker";
import { useModalDialog } from "@/components/useModalDialog";
import { api } from "@/lib/api";
import { openSettings } from "@/lib/client/openSettings";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { taskSubmissionErrorMessage } from "@/lib/client/taskSubmission";
import { useFeedback } from "@/lib/feedback/useFeedback";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { GRID_PRESETS, type GridLayout, type LightingSpec, computeGridCells } from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** 宫格指派表的目标选项（资产衍生行、同集分镜等由调用方按上下文给出，本组件不猜）。 */
export interface GridDestinationOption {
  /** `asset:<id>` / `derived_asset:<id>` / `storyboard:<id>`。 */
  value: string;
  label: string;
}

type Point = { x: number; y: number };
/** 笔迹向量：蒙版只有画笔 / 橡皮，标记层有笔 / 箭头 / 文字。 */
type Stroke =
  | { kind: "brush" | "eraser" | "pen"; size: number; points: Point[] }
  | { kind: "arrow"; size: number; from: Point; to: Point }
  | { kind: "text"; size: number; at: Point; text: string };

type MaskTool = "brush" | "eraser";
type MarkTool = "pen" | "arrow" | "text";

/** 读取舞台叠加层的 token 值；画布不能直接吃 `var()`，所以取计算后的颜色串。 */
function cssToken(element: Element, name: string): string {
  return getComputedStyle(element).getPropertyValue(name).trim();
}

/** 把一组向量笔迹按原图像素画到画布上；`color` 为空时（jsdom 等无样式环境）回退黑色。 */
function paintStrokes(canvas: HTMLCanvasElement, strokes: Stroke[], color: string) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const stroke of strokes) {
    ctx.globalCompositeOperation = stroke.kind === "eraser" ? "destination-out" : "source-over";
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = stroke.size;
    if (stroke.kind === "arrow") {
      const head = Math.max(stroke.size * 3, 12);
      const angle = Math.atan2(stroke.to.y - stroke.from.y, stroke.to.x - stroke.from.x);
      ctx.beginPath();
      ctx.moveTo(stroke.from.x, stroke.from.y);
      ctx.lineTo(stroke.to.x, stroke.to.y);
      ctx.moveTo(stroke.to.x, stroke.to.y);
      ctx.lineTo(
        stroke.to.x - head * Math.cos(angle - Math.PI / 6),
        stroke.to.y - head * Math.sin(angle - Math.PI / 6),
      );
      ctx.moveTo(stroke.to.x, stroke.to.y);
      ctx.lineTo(
        stroke.to.x - head * Math.cos(angle + Math.PI / 6),
        stroke.to.y - head * Math.sin(angle + Math.PI / 6),
      );
      ctx.stroke();
    } else if (stroke.kind === "text") {
      ctx.font = `${stroke.size}px sans-serif`;
      ctx.fillText(stroke.text, stroke.at.x, stroke.at.y);
    } else {
      const [first, ...rest] = stroke.points;
      if (!first) continue;
      ctx.beginPath();
      ctx.moveTo(first.x, first.y);
      if (rest.length === 0) ctx.lineTo(first.x + 0.01, first.y);
      for (const point of rest) ctx.lineTo(point.x, point.y);
      ctx.stroke();
    }
  }
  ctx.globalCompositeOperation = "source-over";
}

/** 画布导出 PNG；浏览器不支持时抛错，由提交流程转成通用失败文案。 */
function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("png_export_failed"))),
      "image/png",
    );
  });
}

/** 蒙版导出：把笔迹层转成白底黑（白 = 编辑区）的原图尺寸 PNG。 */
async function exportMaskPng(canvas: HTMLCanvasElement): Promise<Blob> {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("png_export_failed");
  const source = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const out = document.createElement("canvas");
  out.width = canvas.width;
  out.height = canvas.height;
  const outCtx = out.getContext("2d");
  if (!outCtx) throw new Error("png_export_failed");
  outCtx.putImageData(
    new ImageData(maskAlphaToGray(source.data), canvas.width, canvas.height),
    0,
    0,
  );
  return canvasToPng(out);
}

/**
 * 画笔绘制层：与原图像素同尺寸的画布叠在原图上，指针事件统一处理鼠标 / 触控笔 / 触控。
 * 笔迹由父级持有（撤销与导出都读同一份）；本组件只负责指针 → 笔迹与重绘。
 */
function DrawingLayer({
  width,
  height,
  strokes,
  onStrokes,
  tool,
  size,
  colorToken,
  colorIsChannels,
  textValue,
  canvasRef,
}: {
  width: number;
  height: number;
  strokes: Stroke[];
  onStrokes: (next: Stroke[]) => void;
  tool: MaskTool | MarkTool;
  size: number;
  colorToken: string;
  colorIsChannels: boolean;
  textValue: string;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
}) {
  const drawing = useRef(false);
  const live = useRef<Stroke[]>(strokes);
  live.current = strokes;

  const redraw = useCallback(
    (list: Stroke[]) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const raw = cssToken(canvas, colorToken);
      const color = raw ? (colorIsChannels ? `rgb(${raw})` : raw) : "black";
      paintStrokes(canvas, list, color);
    },
    [canvasRef, colorToken, colorIsChannels],
  );
  useEffect(() => redraw(strokes), [strokes, redraw]);

  const pointOf = (event: React.PointerEvent<HTMLCanvasElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    return pointerToImagePoint(event.clientX, event.clientY, rect, width, height);
  };

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      data-testid="refine-drawing-layer"
      className="absolute inset-0 h-full w-full cursor-crosshair"
      style={{ touchAction: "none" }}
      onPointerDown={(event) => {
        const point = pointOf(event);
        if (tool === "text") {
          const text = textValue.trim();
          if (!text) return;
          onStrokes([...live.current, { kind: "text", size, at: point, text }]);
          return;
        }
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drawing.current = true;
        const next: Stroke =
          tool === "arrow"
            ? { kind: "arrow", size, from: point, to: point }
            : { kind: tool, size, points: [point] };
        onStrokes([...live.current, next]);
      }}
      onPointerMove={(event) => {
        if (!drawing.current) return;
        const point = pointOf(event);
        const list = live.current;
        const last = list[list.length - 1];
        if (!last) return;
        if (last.kind === "arrow") {
          onStrokes([...list.slice(0, -1), { ...last, to: point }]);
        } else if (last.kind !== "text") {
          onStrokes([...list.slice(0, -1), { ...last, points: [...last.points, point] }]);
        }
      }}
      onPointerUp={() => {
        drawing.current = false;
      }}
      onPointerCancel={() => {
        drawing.current = false;
      }}
    />
  );
}

/** 宫格预览线：SVG viewBox 取原图像素，与服务端裁切共用 `computeGridCells`，所见即所切。 */
function GridOverlay({
  width,
  height,
  layout,
}: { width: number; height: number; layout: GridLayout }) {
  const result = computeGridCells(width, height, layout);
  if (!result.ok) return null;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="pointer-events-none absolute inset-0 h-full w-full"
      aria-hidden="true"
      data-testid="refine-grid-overlay"
    >
      {result.cells.map((cell, index) => (
        <g key={`${cell.row}:${cell.col}`}>
          <rect
            x={cell.rect.x}
            y={cell.rect.y}
            width={cell.rect.width}
            height={cell.rect.height}
            fill="none"
            style={{ stroke: "var(--mal-media-grid-line)" }}
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          <text
            x={cell.rect.x + 8}
            y={cell.rect.y + Math.max(width, height) / 32}
            fontSize={Math.max(width, height) / 40}
            style={{ fill: "var(--mal-media-grid-line)" }}
          >
            {index + 1}
          </text>
        </g>
      ))}
    </svg>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block space-y-1">
      <span className="text-12 text-fg-muted">{label}</span>
      <input
        type="number"
        className="input w-full"
        min={min}
        max={max}
        value={value}
        onChange={(event) => {
          const parsed = Number.parseInt(event.target.value, 10);
          onChange(Number.isNaN(parsed) ? min : Math.min(max, Math.max(min, parsed)));
        }}
      />
    </label>
  );
}

/** 精修工作台对话框。 */
export function ImageRefineDialog({
  projectId,
  candidateId,
  imageSrc,
  gridDestinations = [],
  newDerivedBaseAssetId = null,
  lightingBaseline = null,
  onClose,
  onQueued,
  onOpenSettings,
}: {
  projectId: string;
  candidateId: string;
  /** 原图的可访问地址（调用方用 `resolveMediaSrc` 拼好）。 */
  imageSrc: string;
  /** 宫格指派的目标选项；不传则指派表只剩「新建衍生」（需要 `newDerivedBaseAssetId`）。 */
  gridDestinations?: GridDestinationOption[];
  /** 「新建衍生」所属的基础资产；缺省不提供新建选项。 */
  newDerivedBaseAssetId?: string | null;
  /** 来源是分镜且其场景有光影基准时，光影模式默认填入它。 */
  lightingBaseline?: LightingSpec | null;
  onClose: () => void;
  /** 入队成功后通知宿主（宿主可据此刷新自己的查询）。 */
  onQueued?: () => void;
  /** 空态「去设置」的动作；缺省通过 openSettings 通道直跳 API 连接分区（D-1405）。 */
  onOpenSettings?: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const feedback = useFeedback();
  const dialogRef = useModalDialog(true, onClose);

  const [model, setModel] = useState<string | null>(null);
  const [selectedMode, setSelectedMode] = useState<RefineDialogMode | null>(null);
  const [prompt, setPrompt] = useState("");
  const [instruction, setInstruction] = useState("");
  const [featherPx, setFeatherPx] = useState(4);
  const [maskTool, setMaskTool] = useState<MaskTool>("brush");
  const [markTool, setMarkTool] = useState<MarkTool>("pen");
  const [brushSize, setBrushSize] = useState(48);
  const [markText, setMarkText] = useState("");
  const [maskStrokes, setMaskStrokes] = useState<Stroke[]>([]);
  const [markStrokes, setMarkStrokes] = useState<Stroke[]>([]);
  const [lighting, setLighting] = useState<LightingSpec>(
    () => lightingBaseline ?? lightingWithPreset("soft_daylight"),
  );
  const [lightingTouched, setLightingTouched] = useState(false);
  const [gridLayout, setGridLayout] = useState<GridLayout>(() => defaultGridLayout("2x2"));
  const [gridDrafts, setGridDrafts] = useState<Record<string, GridAssignmentDraft>>({});
  const [error, setError] = useState<string | null>(null);
  const maskCanvas = useRef<HTMLCanvasElement | null>(null);
  const markCanvas = useRef<HTMLCanvasElement | null>(null);

  const optionsPath = `/api/projects/${projectId}/media-candidates/${candidateId}/refine-options`;
  const options = useQuery({
    queryKey: ["refine-options", projectId, candidateId, model],
    queryFn: () =>
      api<RefineOptions>(model ? `${optionsPath}?model=${encodeURIComponent(model)}` : optionsPath),
  });
  const view = refineViewState(options.data);
  const modes = view.kind === "ready" ? view.modes : [];
  const mode: RefineDialogMode | null =
    selectedMode && modes.includes(selectedMode) ? selectedMode : (modes[0] ?? null);
  const width = options.data?.source.width ?? 0;
  const height = options.data?.source.height ?? 0;

  const gridResult = useMemo(
    () => (width > 0 && height > 0 ? computeGridCells(width, height, gridLayout) : null),
    [width, height, gridLayout],
  );
  const gridAssigned = Object.values(gridDrafts).filter((draft) => draft.destination).length;
  const gridBody = buildGridSplitBody(gridLayout, gridDrafts, newDerivedBaseAssetId);

  const submit = useMutation({
    mutationFn: async () => {
      if (!mode) return;
      const base = `/api/projects/${projectId}/media-candidates/${candidateId}`;
      if (mode === "grid_split") {
        await api(`${base}/grid-split`, { method: "POST", json: gridBody });
        return;
      }
      const form = new FormData();
      form.set(
        "spec",
        JSON.stringify(buildRefineSpec(mode, { prompt, instruction, featherPx, lighting, model })),
      );
      if (mode === "inpaint" && maskCanvas.current) {
        form.set("mask", await exportMaskPng(maskCanvas.current), "mask.png");
      }
      if (mode === "mark_edit" && markCanvas.current && markStrokes.length > 0) {
        form.set("markup", await canvasToPng(markCanvas.current), "markup.png");
      }
      await api(`${base}/refine`, { method: "POST", body: form });
    },
    onSuccess: () => {
      invalidateTasksQuery(queryClient, projectId);
      try {
        feedback.notify({ tone: "success", message: t.refineQueued, mergeKey: "image-refine" });
      } catch {
        // 反馈栈未挂载（单测 / 嵌入场景）时不影响入队结果。
      }
      onQueued?.();
      onClose();
    },
    onError: (caught) => setError(taskSubmissionErrorMessage(caught, t)),
  });

  const enabled =
    mode !== null &&
    canSubmitRefine(mode, {
      prompt,
      instruction,
      hasMask: maskStrokes.some((stroke) => stroke.kind === "brush"),
      gridAssigned,
      submitting: submit.isPending,
    });

  const word = (key: string) => (t as Record<string, string>)[key] ?? key;
  const submitLabel = mode
    ? submit.isPending
      ? t.refineSubmitting
      : interpolateMessage(t[refineSubmitLabelKey(mode)], { count: gridAssigned })
    : "";
  const modeLabel: Record<RefineDialogMode, string> = {
    inpaint: t.refineModeInpaint,
    mark_edit: t.refineModeMarkEdit,
    view_relight: t.refineModeRelight,
    grid_split: t.refineModeGridSplit,
  };

  const strokesFor = mode === "inpaint" ? maskStrokes : markStrokes;
  const setStrokesFor = mode === "inpaint" ? setMaskStrokes : setMarkStrokes;
  const paintMode = mode === "inpaint" || mode === "mark_edit";

  const setDraft = (key: string, patch: Partial<GridAssignmentDraft>) =>
    setGridDrafts((current) => ({
      ...current,
      [key]: { destination: "", newName: "", adopt: false, ...current[key], ...patch },
    }));

  const destinationOptions: GridDestinationOption[] = [
    ...gridDestinations,
    ...(newDerivedBaseAssetId
      ? (["pose", "expression"] as const).map((kind) => ({
          value: `new:${kind}`,
          label: `${t.gridSplitNewDerived} · ${word(`derivedKind_${kind}`)}`,
        }))
      : []),
  ];

  const stage = (
    <div
      className="relative mx-auto w-full overflow-hidden rounded-lg bg-letterbox"
      style={{
        aspectRatio: width > 0 && height > 0 ? `${width} / ${height}` : "4 / 3",
        maxHeight: "70dvh",
      }}
    >
      <img src={imageSrc} alt="" className="absolute inset-0 h-full w-full object-contain" />
      {width > 0 && mode === "inpaint" && (
        <DrawingLayer
          width={width}
          height={height}
          strokes={maskStrokes}
          onStrokes={setMaskStrokes}
          tool={maskTool}
          size={brushSize}
          colorToken="--mal-media-mask-fill"
          colorIsChannels={false}
          textValue=""
          canvasRef={maskCanvas}
        />
      )}
      {width > 0 && mode === "mark_edit" && (
        <DrawingLayer
          width={width}
          height={height}
          strokes={markStrokes}
          onStrokes={setMarkStrokes}
          tool={markTool}
          size={Math.max(4, Math.round(brushSize / 4))}
          colorToken="--mal-media-annotation"
          colorIsChannels
          textValue={markText}
          canvasRef={markCanvas}
        />
      )}
      {width > 0 && mode === "grid_split" && (
        <GridOverlay width={width} height={height} layout={gridLayout} />
      )}
    </div>
  );

  return (
    <dialog
      ref={dialogRef}
      onCancel={onClose}
      aria-label={t.refineDialogTitle}
      className="relative z-10 m-auto max-h-[92dvh] w-full overflow-y-auto rounded-xl border border-line bg-raised p-5 shadow-modal backdrop:bg-[var(--mal-overlay-modal)]"
      style={{ maxWidth: "min(1040px, calc(100vw - 32px))" }}
    >
      <h2 className="mb-3 text-18 font-medium text-fg-heading">{t.refineDialogTitle}</h2>
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0">{stage}</div>
        <div className="min-w-0 space-y-3">
          {view.kind === "loading" && (
            <output data-testid="refine-loading" aria-label={t.loading} className="block space-y-2">
              <div className="h-8 w-full rounded-lg bg-chip" />
              <div className="h-24 w-full rounded-lg bg-chip" />
            </output>
          )}
          {view.kind === "source_unavailable" && (
            <p role="alert" className="text-13 text-status-danger-fg">
              {taskSubmissionErrorMessage(new Error(view.reason), t)}
            </p>
          )}
          {view.kind === "no_capable_model" && (
            <div data-testid="refine-empty" className="space-y-2">
              <p className="text-13 text-fg-muted">{t.refineNoCapableModel}</p>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={onOpenSettings ?? (() => openSettings("connections"))}
              >
                {t.refineGoToSettings}
              </button>
            </div>
          )}
          {view.kind !== "loading" && (
            <div className="space-y-1">
              <span className="text-12 font-medium text-fg-muted">{t.refineModelLabel}</span>
              <ModelPicker
                kind="image"
                compact
                scope="owner"
                value={parseCanvasModel(model)}
                onChange={(value) => {
                  setModel(canvasModelReference(value));
                  setError(null);
                }}
              />
            </div>
          )}
          {mode && (
            <>
              <div role="tablist" aria-label={t.refineModeLabel} className="flex flex-wrap gap-1">
                {modes.map((entry) => (
                  <button
                    type="button"
                    role="tab"
                    key={entry}
                    aria-selected={entry === mode}
                    className={entry === mode ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"}
                    onClick={() => {
                      setSelectedMode(entry);
                      setError(null);
                    }}
                  >
                    {modeLabel[entry]}
                  </button>
                ))}
              </div>

              {mode === "inpaint" && (
                <div className="space-y-2">
                  <p className="text-12 text-fg-muted">{t.refineMaskHint}</p>
                  <div className="flex flex-wrap gap-1">
                    {(["brush", "eraser"] as const).map((tool) => (
                      <button
                        type="button"
                        key={tool}
                        aria-pressed={maskTool === tool}
                        className={
                          maskTool === tool ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"
                        }
                        onClick={() => setMaskTool(tool)}
                      >
                        {tool === "brush" ? t.refineBrush : t.refineEraser}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={maskStrokes.length === 0}
                      onClick={() => setMaskStrokes((list) => list.slice(0, -1))}
                    >
                      {t.refineUndo}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={maskStrokes.length === 0}
                      onClick={() => setMaskStrokes([])}
                    >
                      {t.refineClear}
                    </button>
                  </div>
                  <label className="block space-y-1">
                    <span className="flex justify-between text-12 text-fg-muted">
                      {t.refineBrushSize}
                      <span className="tabular-nums">{brushSize}</span>
                    </span>
                    <input
                      type="range"
                      min={8}
                      max={256}
                      value={brushSize}
                      className="w-full"
                      onChange={(event) => setBrushSize(Number(event.target.value))}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="flex justify-between text-12 text-fg-muted">
                      {t.refineFeather}
                      <span className="tabular-nums">{featherPx}</span>
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={32}
                      value={featherPx}
                      className="w-full"
                      onChange={(event) => setFeatherPx(Number(event.target.value))}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-12 font-medium text-fg-muted">{t.refinePromptLabel}</span>
                    <textarea
                      className="textarea w-full"
                      rows={3}
                      value={prompt}
                      maxLength={2000}
                      onChange={(event) => setPrompt(event.target.value)}
                    />
                  </label>
                </div>
              )}

              {mode === "mark_edit" && (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-1">
                    {(["pen", "arrow", "text"] as const).map((tool) => (
                      <button
                        type="button"
                        key={tool}
                        aria-pressed={markTool === tool}
                        className={
                          markTool === tool ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"
                        }
                        onClick={() => setMarkTool(tool)}
                      >
                        {word(`refineTool${tool[0]?.toUpperCase()}${tool.slice(1)}`)}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={markStrokes.length === 0}
                      onClick={() => setMarkStrokes((list) => list.slice(0, -1))}
                    >
                      {t.refineUndo}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={markStrokes.length === 0}
                      onClick={() => setMarkStrokes([])}
                    >
                      {t.refineClear}
                    </button>
                  </div>
                  {markTool === "text" && (
                    <input
                      type="text"
                      className="input w-full"
                      aria-label={t.refineToolText}
                      placeholder={t.refineToolTextPlaceholder}
                      value={markText}
                      onChange={(event) => setMarkText(event.target.value)}
                    />
                  )}
                  <label className="block space-y-1" htmlFor="refine-instruction">
                    <span className="text-12 font-medium text-fg-muted">
                      {t.refineInstructionLabel}
                    </span>
                  </label>
                  <textarea
                    id="refine-instruction"
                    className="textarea w-full"
                    rows={3}
                    value={instruction}
                    maxLength={2000}
                    onChange={(event) => setInstruction(event.target.value)}
                  />
                </div>
              )}

              {mode === "view_relight" && (
                <div className="space-y-2">
                  {lightingBaseline && !lightingTouched && (
                    <p className="text-12 text-fg-muted">{t.lightingFromBaseline}</p>
                  )}
                  <LightingControl
                    value={lighting}
                    onChange={(next) => {
                      setLighting(next);
                      setLightingTouched(true);
                    }}
                  />
                </div>
              )}

              {mode === "grid_split" && (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <span className="text-12 font-medium text-fg-muted">{t.gridSplitPresets}</span>
                    <div className="flex flex-wrap gap-1">
                      {(Object.keys(GRID_PRESETS) as (keyof typeof GRID_PRESETS)[]).map(
                        (preset) => {
                          const { rows, cols } = GRID_PRESETS[preset];
                          const active = gridLayout.rows === rows && gridLayout.cols === cols;
                          return (
                            <button
                              type="button"
                              key={preset}
                              aria-pressed={active}
                              className={active ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"}
                              onClick={() => {
                                setGridLayout((layout) => ({ ...layout, rows, cols }));
                                setGridDrafts({});
                              }}
                            >
                              {preset.replace("x", "×")}
                            </button>
                          );
                        },
                      )}
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <NumberField
                      label={t.gridSplitRows}
                      value={gridLayout.rows}
                      min={1}
                      max={6}
                      onChange={(rows) => {
                        setGridLayout((layout) => ({ ...layout, rows }));
                        setGridDrafts({});
                      }}
                    />
                    <NumberField
                      label={t.gridSplitCols}
                      value={gridLayout.cols}
                      min={1}
                      max={6}
                      onChange={(cols) => {
                        setGridLayout((layout) => ({ ...layout, cols }));
                        setGridDrafts({});
                      }}
                    />
                    <NumberField
                      label={t.gridSplitMargin}
                      value={gridLayout.margin.top}
                      min={0}
                      max={512}
                      onChange={(edge) =>
                        setGridLayout((layout) => ({
                          ...layout,
                          margin: { top: edge, right: edge, bottom: edge, left: edge },
                        }))
                      }
                    />
                    <NumberField
                      label={t.gridSplitGutter}
                      value={gridLayout.gutter.x}
                      min={0}
                      max={256}
                      onChange={(gap) =>
                        setGridLayout((layout) => ({ ...layout, gutter: { x: gap, y: gap } }))
                      }
                    />
                    <NumberField
                      label={t.gridSplitInset}
                      value={gridLayout.insetPx}
                      min={0}
                      max={64}
                      onChange={(insetPx) => setGridLayout((layout) => ({ ...layout, insetPx }))}
                    />
                  </div>
                  {gridResult && !gridResult.ok && (
                    <p role="alert" className="text-12 text-status-danger-fg">
                      {t.gridSplitInvalid}
                    </p>
                  )}
                  {gridResult?.ok && (
                    <ul className="space-y-2">
                      {gridResult.cells.map((cell, index) => {
                        const key = gridCellKey(cell.row, cell.col);
                        const draft = gridDrafts[key];
                        const isNew = draft?.destination.startsWith("new:") ?? false;
                        return (
                          <li key={key} className="space-y-1 rounded-lg border border-line p-2">
                            <div className="flex items-center gap-2">
                              <span className="w-12 shrink-0 text-12 text-fg-muted">
                                {interpolateMessage(t.gridSplitCell, { n: index + 1 })}
                              </span>
                              <select
                                className="input min-w-0 flex-1"
                                aria-label={interpolateMessage(t.gridSplitDestination, {
                                  n: index + 1,
                                })}
                                value={draft?.destination ?? ""}
                                onChange={(event) =>
                                  setDraft(key, { destination: event.target.value })
                                }
                              >
                                <option value="">{t.gridSplitNone}</option>
                                {destinationOptions.map((option) => (
                                  <option key={option.value} value={option.value}>
                                    {option.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                            {isNew && (
                              <input
                                type="text"
                                className="input w-full"
                                aria-label={t.gridSplitNewName}
                                placeholder={t.gridSplitNewName}
                                maxLength={80}
                                value={draft?.newName ?? ""}
                                onChange={(event) => setDraft(key, { newName: event.target.value })}
                              />
                            )}
                            <label className="flex items-center gap-2 text-12 text-fg-muted">
                              <input
                                type="checkbox"
                                checked={draft?.adopt ?? false}
                                disabled={!draft?.destination}
                                onChange={(event) => setDraft(key, { adopt: event.target.checked })}
                              />
                              {t.gridSplitAdopt}
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}

              {needsWholeImageNote(mode) && (
                <p data-testid="refine-whole-image-note" className="text-12 text-fg-muted">
                  {t.refineWholeImageNote}
                </p>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="text-12 text-status-danger-fg">
              {error}
            </p>
          )}
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn btn-outline" onClick={onClose}>
          {t.cancel}
        </button>
        {mode && (
          <button
            type="button"
            className="btn"
            disabled={!enabled}
            onClick={() => {
              setError(null);
              submit.mutate();
            }}
          >
            {submitLabel}
          </button>
        )}
      </div>
    </dialog>
  );
}
