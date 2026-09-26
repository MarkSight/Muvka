"use client";

/**
 * 单个镜头的走位编排器：俯视舞台上的演员标记（拖动移位、朝向）、景别与机位。
 *
 * 数据通道：受控组件，值来自父级的 `value`，每次交互都通过 `onChange` 上抛整份 blocking；组件内不发
 * 请求、不落库，保存由父级负责。
 * 边界：镜头运动预设归 `CameraPresetControl`，多关键帧归 `KeyframeEditor`，任务派发与错误回显归父级。
 * 状态集合：`{}` 表示还没编排过，显示空态提示与「添加走位」；已编排时显示舞台、演员列表与机位；
 * 演员数量到达上限时在列表上方显示错误文案。没有 loading / error 查询态。
 * 响应式：舞台固定 `aspect-[5/4]` 占满卡片宽度，演员按百分比定位，缩放窗口不跑位。
 * 动画：无——拖动只改定位样式；标记的朝向用 HTML 元素的 `transform: rotate(...)`，不用 SVG 变换。
 */

import { useI18n } from "@/lib/i18n/provider";
import {
  BLOCKING_MAX_ACTORS,
  BLOCKING_STAGE_LIMITS,
  type BlockingActor,
  type PopulatedStoryboardBlocking,
  type StoryboardBlocking,
} from "@markartland/shared";
import { useState } from "react";

/**
 * 景别枚举的取值与顺序；下拉必须经 `shotSize_*` 字典键取文案，不能直接渲染枚举值——
 * `shotControlComponents.test.ts` 按源码文本锁定这条（2026-09-05 治理）。
 */
const SHOT_SIZES = [
  "extreme_wide",
  "wide",
  "full",
  "medium",
  "medium_close",
  "close_up",
  "extreme_close_up",
] as const;

/** 镜头还没有走位（约定为 `{}`）时给出的默认布局：10m × 8m 的舞台、空演员、站在原点朝正前方的机位。 */
export function defaultBlocking(): PopulatedStoryboardBlocking {
  return {
    version: 1,
    stage: { widthM: 10, depthM: 8 },
    actors: [],
    camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0, shotSize: "medium", endPose: null },
  };
}

/** 把坐标夹到舞台范围内；舞台原点在中心（A-1），所以 `x` 的上下界是 `±widthM/2`，`y` 是 `±depthM/2`，
 * 单位与输入一致（米）。 */
export function clampActorPosition(
  position: { x: number; y: number },
  stage: { widthM: number; depthM: number },
): { x: number; y: number } {
  const halfWidth = stage.widthM / 2;
  const halfDepth = stage.depthM / 2;
  return {
    x: Math.min(halfWidth, Math.max(-halfWidth, position.x)),
    y: Math.min(halfDepth, Math.max(-halfDepth, position.y)),
  };
}

/** 拖动一个演员标记：先夹到舞台范围再写回。返回新对象，入参不被修改（受控组件靠这个保证 React
 * 能识别到变化）。演员 id 不存在时原样返回一份新对象。 */
export function moveActor(
  blocking: PopulatedStoryboardBlocking,
  actorId: string,
  position: { x: number; y: number },
): PopulatedStoryboardBlocking {
  const clamped = clampActorPosition(position, blocking.stage);
  return {
    ...blocking,
    actors: blocking.actors.map((actor) =>
      actor.id === actorId ? { ...actor, x: clamped.x, y: clamped.y } : actor,
    ),
  };
}

/** 加演员的结果：成功带回新的 blocking；失败只有「到达人数上限」一种原因。 */
export type AddActorResult =
  | { ok: true; blocking: PopulatedStoryboardBlocking }
  | { ok: false; reason: "actor_limit_reached" };

/** 追加一个演员标记；到达 `BLOCKING_MAX_ACTORS` 时拒绝并回 reason，不静默丢弃、也不截断已有演员。 */
export function addActor(
  blocking: PopulatedStoryboardBlocking,
  actor: BlockingActor,
): AddActorResult {
  if (blocking.actors.length >= BLOCKING_MAX_ACTORS) {
    return { ok: false, reason: "actor_limit_reached" };
  }
  return { ok: true, blocking: { ...blocking, actors: [...blocking.actors, actor] } };
}

/** 按 id 摘掉一个演员标记；id 不存在时返回一份等价的新对象。 */
export function removeActor(
  blocking: PopulatedStoryboardBlocking,
  actorId: string,
): PopulatedStoryboardBlocking {
  return { ...blocking, actors: blocking.actors.filter((actor) => actor.id !== actorId) };
}

/** 区分「还没编排」（空对象）与已编排的数据：只有带 `version` 的才是已编排形状。 */
function isPopulated(value: StoryboardBlocking): value is PopulatedStoryboardBlocking {
  return "version" in value;
}

/** 把舞台中心坐标（米）折算成容器内的百分比，供绝对定位使用。 */
function percent(value: number, span: number): number {
  return ((value + span / 2) / span) * 100;
}

/** 走位编辑器的受控契约：数据在父级，变更原样上抛。 */
export interface BlockingEditorProps {
  /** 受控值；`{}` 表示这个镜头还没编排过（A-D1）。 */
  value: StoryboardBlocking;
  onChange: (next: StoryboardBlocking) => void;
}

/**
 * 俯视（2.5D）走位编辑器：舞台 + 演员标记（拖动、朝向、景别）+ 机位与朝向。
 *
 * 完全受控：数据只在父级的 `value` 里，本组件不存副本，每次拖动/加删/改选项都立即 `onChange` 上抛整份
 * 新对象，保存时机（自动保存或显式提交）由父级决定。失败回滚也在父级——上抛失败时父级可以丢弃这次
 * 变更，本组件没有内部草稿可回滚。`addActorError` 与 `draggingActorId` 只是交互态。
 * 上限是唯一的并发守卫：加人走 `addActor`，超限直接拒绝并提示；拖动同时只认一个 `draggingActorId`，
 * 指针抬起或移出舞台即结束。
 * 范围限定：不做 3D、不做骨骼姿态、不做多关键帧路径（见设计差异台账）。
 */
export function BlockingEditor({ value, onChange }: BlockingEditorProps) {
  const { t } = useI18n();
  const [addActorError, setAddActorError] = useState<string | null>(null);
  const [draggingActorId, setDraggingActorId] = useState<string | null>(null);

  if (!isPopulated(value)) {
    return (
      <div className="panel space-y-3 p-4 text-sm text-zinc-300">
        <p>{t.blockingEmptyHint}</p>
        <button type="button" className="btn" onClick={() => onChange(defaultBlocking())}>
          {t.blockingAdd}
        </button>
      </div>
    );
  }

  const blocking = value;
  const { widthM, depthM } = blocking.stage;

  function handleAddActor() {
    // id 用时间戳加当前人数拼成，够本地唯一即可；label 按人数序号取默认文案，本组件不提供改名入口。
    const result = addActor(blocking, {
      id: `actor_${Date.now()}_${blocking.actors.length}`,
      assetId: null,
      label: t.blockingActorDefaultLabel.replace("{index}", String(blocking.actors.length + 1)),
      x: 0,
      y: 0,
      facingDeg: 0,
    });
    if (!result.ok) {
      setAddActorError(t.blockingActorLimitError.replace("{max}", String(BLOCKING_MAX_ACTORS)));
      return;
    }
    setAddActorError(null);
    onChange(result.blocking);
  }

  /** 指针位置 → 舞台坐标（米）：以容器左上角为基准取比例，再减半跨度把原点挪到中心。 */
  function stagePointToMeters(event: React.PointerEvent<HTMLDivElement>): { x: number; y: number } {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratioX = (event.clientX - rect.left) / rect.width;
    const ratioY = (event.clientY - rect.top) / rect.height;
    return { x: ratioX * widthM - widthM / 2, y: ratioY * depthM - depthM / 2 };
  }

  return (
    <div className="panel space-y-4 p-4">
      <div className="flex items-center justify-between text-sm text-zinc-300">
        <span>
          {t.blockingStageLabel
            .replace("{width}", String(widthM))
            .replace("{depth}", String(depthM))
            .replace("{min}", String(BLOCKING_STAGE_LIMITS.minM))
            .replace("{max}", String(BLOCKING_STAGE_LIMITS.maxM))}
        </span>
        {/* 清空写回空对象，回到「未编排」而不是留一份空舞台；之后再点添加会用默认布局重建。 */}
        <button type="button" className="btn-ghost" onClick={() => onChange({})}>
          {t.blockingClear}
        </button>
      </div>

      <div
        aria-label={t.blockingStageAria}
        className="relative aspect-[5/4] w-full rounded-xl border border-line bg-panel"
        onPointerMove={(event) => {
          // 只有从一个标记按下后才跟随指针移动；抬起或移出舞台即结束拖动，避免拖出后继续吸附。
          if (!draggingActorId) return;
          onChange(moveActor(blocking, draggingActorId, stagePointToMeters(event)));
        }}
        onPointerUp={() => setDraggingActorId(null)}
        onPointerLeave={() => setDraggingActorId(null)}
      >
        {blocking.actors.map((actor) => (
          <button
            key={actor.id}
            type="button"
            title={actor.label}
            aria-label={t.blockingActorAria.replace("{label}", actor.label)}
            className="absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border border-status-success-border bg-status-success/70 text-10 text-white"
            style={{
              left: `${percent(actor.x, widthM)}%`,
              top: `${percent(actor.y, depthM)}%`,
              transform: `translate(-50%, -50%) rotate(${actor.facingDeg}deg)`,
            }}
            onPointerDown={() => setDraggingActorId(actor.id)}
          />
        ))}
        <div
          aria-label={t.blockingCameraAria}
          className="absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-keycap border border-accent bg-accent/70"
          style={{
            left: `${percent(blocking.camera.x, widthM)}%`,
            top: `${percent(blocking.camera.y, depthM)}%`,
          }}
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-sm text-zinc-300">
            {t.blockingActorsCount
              .replace("{count}", String(blocking.actors.length))
              .replace("{max}", String(BLOCKING_MAX_ACTORS))}
          </span>
          <button type="button" className="btn-ghost" onClick={handleAddActor}>
            {t.blockingAddActor}
          </button>
        </div>
        {addActorError && <p className="text-xs text-status-danger-fg">{addActorError}</p>}
        <ul className="space-y-1">
          {blocking.actors.map((actor) => (
            <li key={actor.id} className="flex items-center gap-2 text-xs text-zinc-300">
              <span className="min-w-0 flex-1 truncate">{actor.label}</span>
              <span>
                ({actor.x.toFixed(1)}, {actor.y.toFixed(1)})
              </span>
              <span>{actor.facingDeg}°</span>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => onChange(removeActor(blocking, actor.id))}
              >
                {t.blockingRemoveActor}
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="space-y-2 text-xs text-zinc-300">
        <p className="text-sm text-zinc-200">{t.blockingCameraSectionTitle}</p>
        <label className="flex items-center gap-2">
          {t.blockingShotSizeLabel}
          <select
            className="input"
            value={blocking.camera.shotSize}
            onChange={(event) =>
              onChange({
                ...blocking,
                camera: {
                  ...blocking.camera,
                  shotSize: event.target.value as (typeof SHOT_SIZES)[number],
                },
              })
            }
          >
            {SHOT_SIZES.map((size) => (
              <option key={size} value={size}>
                {t[`shotSize_${size}` as keyof typeof t] ?? size}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2">
          {t.blockingFacingLabel}
          <input
            type="range"
            min={0}
            max={359}
            value={blocking.camera.facingDeg}
            onChange={(event) =>
              onChange({
                ...blocking,
                camera: { ...blocking.camera, facingDeg: Number(event.target.value) },
              })
            }
          />
          {blocking.camera.facingDeg}°
        </label>
      </div>
    </div>
  );
}
