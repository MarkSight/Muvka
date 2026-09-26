"use client";

/**
 * 生成卡里 prompt 旁的 AI 润色入口：一个纯符号按钮（首页生成卡 2026-09-24）。
 *
 * 数据通道：`GenerationComposer` 传 `pending` / `burst` / `canUndo`，并实现 `onPolish`、`onUndo`；
 * 本组件不发请求、不持有 prompt 文本。
 * 刻意的取舍：做成符号而不是带文案的按钮，与灵感行的图标同视觉重量；但它仍是真 `<button>`，
 * 有 i18n 可访问名与 `aria-busy`，键盘与屏幕阅读器拿到的是同一个动作。
 * 状态集合：idle / pending（图标闪烁 + `aria-busy`）。`canUndo` 且非 pending 时多一个撤销按钮；
 * 润色进行中不显示撤销，避免把上一版文本和正在跑的请求混在一起。
 * 动画：按一下重放一次爆星环，实现方式是 `key={burst}` 重挂 `.gc-sparks`（只改 key，不动几何）；
 * 星点数量由 `SPARK_COUNT` 决定，角度在 CSS 里按 `--spark-i` / `--spark-n` 算；`prefers-reduced-motion`
 * 下由 `creationHome.css` 统一 `animation: none`。响应式：跟随卡片，无断点分支。
 */

import { useI18n } from "@/lib/i18n/provider";
import { Undo2, WandSparkles } from "lucide-react";
import type { CSSProperties } from "react";

/** 爆星环的星点数量；只影响装饰，角度由 CSS 按数量均分（360deg / n × i）。 */
const SPARK_COUNT = 10;

/** 润色入口的渲染入参；请求与撤销由父级实现，本组件只报告点击。 */
export interface ComposerPolishProps {
  /** 父级的文本模型调用进行中；期间点击不再触发新的润色。 */
  pending: boolean;
  /** 每次按下自增，用作爆星节点的 key，让同一动画重新播放。 */
  burst: number;
  /** 是否可撤销上一次润色（父级存着润色前的文本）。 */
  canUndo: boolean;
  onPolish: () => void;
  onUndo: () => void;
}

/**
 * 渲染润色符号与（可选）撤销按钮。`pending` 期间点击被忽略：按钮保持可聚焦，用 `aria-busy`
 * 而不是 `disabled` 表达忙碌，否则点击时焦点会丢。
 */
export function ComposerPolish(props: ComposerPolishProps) {
  const { t } = useI18n();
  return (
    <span className="gc-polish-wrap">
      <button
        type="button"
        className="gc-polish"
        data-polish-state={props.pending ? "pending" : "idle"}
        aria-label={props.pending ? t.generationComposerPolishing : t.generationComposerPolish}
        aria-busy={props.pending}
        title={props.pending ? t.generationComposerPolishing : t.generationComposerPolish}
        onClick={() => {
          // pending 期间忽略点击：不叠加第二次润色。
          if (!props.pending) props.onPolish();
        }}
      >
        <WandSparkles size={16} aria-hidden="true" />
        {props.burst > 0 && (
          <span key={props.burst} className="gc-sparks" aria-hidden="true">
            {Array.from({ length: SPARK_COUNT }, (_, index) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed decorative ring, order never changes
                key={index}
                className="gc-spark"
                style={{ "--spark-i": index, "--spark-n": SPARK_COUNT } as CSSProperties}
              />
            ))}
          </span>
        )}
      </button>
      {props.canUndo && !props.pending && (
        <button
          type="button"
          className="gc-polish-undo"
          aria-label={t.generationComposerPolishUndo}
          title={t.generationComposerPolishUndo}
          onClick={props.onUndo}
        >
          <Undo2 size={13} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
