"use client";

/**
 * 生成卡的规格 chip 与浮层原语：一个真按钮（`aria-haspopup`/`aria-expanded`）点开一块玻璃面板。
 *
 * 数据通道：无请求。`label` / `value` / `valueText` 由调用方（`GenerationComposer`）从能力投影算出，
 * 选项内容由调用方通过 `children` 传入。
 * 边界：不决定有哪些选项，也不解释冲突语义；`conflict` 只落到 `data-conflict` 供样式描边。
 * 交互契约：面板在外部 pointerdown、Escape（焦点回到按钮）或选项调用 `close()` 时关闭；选项是命名
 * `radiogroup` 里的 `role="radio"` 按钮，键盘与屏幕阅读器沿用原生按钮语义。
 * 不变量：`static` 档只渲染静态 chip（单一合法值或被策略锁死），不渲染按钮与面板，也不进 tab 序。
 * 触控：chip 本体高 32px，44px 的点击热区由 `creationHome.css` 里 `.gc-pill::after` 那层透明伪元素撑出，
 * 不要为了热区把 chip 本身改高。
 * 响应式：面板位置由 `align` 与 CSS 决定，无断点分支。动画：面板显隐走 CSS class。
 */

import { AspectGlyph } from "@/components/media/AspectGlyph";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

/**
 * 视觉规范 §7.2/§7.10：chip 与比例菜单项前的示意框用共享的精确几何（外接 14×14 盒，`adaptive`
 * 与非法值画虚线方块），不在本地另画一个等比盒子。这里再导出一次，让 composer 侧只依赖本模块。
 * @see docs/designs/2026-09-25-视觉规范.md
 */
export { AspectGlyph };

/**
 * §7.10「[AspectGlyph] 值」：给共享 `AspectGlyph` 包上它描绘的比例，供样式与断言按 `data-aspect-glyph`
 * 定位。纯展示——旁边的比例文字才是可访问名，`AspectGlyph` 自身仍是 `aria-hidden`。
 */
export function AspectGlyphMark({ aspect, size }: { aspect: string; size?: number }) {
  return (
    <span data-aspect-glyph={aspect}>
      <AspectGlyph aspect={aspect} size={size} />
    </span>
  );
}

/** 规格 chip 的渲染入参；选项内容与冲突语义都由调用方决定。 */
export interface ComposerPopoverProps {
  /** 设置项名（「画面比例」），同时用作按钮可访问名与面板标题。 */
  label: string;
  /** chip 上显示的值，可以是节点（比例示意框 + 文字）。 */
  value: ReactNode;
  /** 进可访问名的纯文本值（`9:16`）；与 `label` 相同时不再拼「label: value」。 */
  valueText: string;
  icon?: ReactNode;
  /** 挂到 `data-chip` 的字段键（`aspect` / `resolution` / `model` …），供样式与断言定位。 */
  chip: string;
  /** 该 chip 是否被冲突命中；true 时只加 `data-conflict` 描边，不改选项。 */
  conflict?: boolean;
  /** 只有一个合法值或被策略锁死时只渲染静态 chip（无按钮、无面板、不可聚焦）。 */
  static?: boolean;
  /** hover 提示，例如「只有一档分辨率」的解释。 */
  title?: string;
  /** 面板与 chip 的对齐方向；靠右的 chip（模型选择）用 `end`。 */
  align?: "start" | "end";
  /** 面板附加类，供各面板自定义内部布局。 */
  panelClassName?: string;
  /** 面板内容；收到 `close()`，选中后调用它以关闭并把焦点还给 chip。 */
  children?: (close: () => void) => ReactNode;
}

/**
 * 渲染 chip 与可选面板。`static` 时只输出带 `role="img"` 的静态块——它自己不响应点击，
 * 所以不放在按钮里。
 */
export function ComposerPopover(props: ComposerPopoverProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    // 只在打开期间订阅 document：关闭后不留全局监听。
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  /** 关闭面板并把焦点还给 chip，键盘用户按 Escape 后不会丢焦点位置。 */
  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  if (props.static) {
    return (
      <div
        className="gc-pill gc-pill-static"
        data-chip={props.chip}
        data-conflict={props.conflict ? "true" : undefined}
        title={props.title}
        aria-label={`${props.label}: ${props.valueText}`}
        role="img"
      >
        {props.icon}
        <span className="gc-pill-value">{props.value}</span>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className="gc-pop"
      data-chip={props.chip}
      data-conflict={props.conflict ? "true" : undefined}
      data-open={open ? "true" : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          // 面板开着时 Escape 只关面板：Shell 也在容器上监听 Escape 关抽屉，这里 stopPropagation
          // 避免一次按键把抽屉一起关掉。
          event.stopPropagation();
          close();
        }
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="gc-pill"
        data-conflict={props.conflict ? "true" : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={
          props.valueText === props.label ? props.label : `${props.label}: ${props.valueText}`
        }
        title={props.title}
        onClick={() => setOpen((current) => !current)}
      >
        {props.icon}
        <span className="gc-pill-value">{props.value}</span>
        <ChevronDown size={13} aria-hidden="true" className="gc-pill-caret" />
      </button>
      {open && props.children && (
        <div
          id={panelId}
          // biome-ignore lint/a11y/useSemanticElements: a non-modal anchored panel; <dialog> brings top-layer/UA modal styling this popover must not have.
          role="dialog"
          aria-label={props.label}
          className={`gc-pop-panel ${props.panelClassName ?? ""}`}
          data-align={props.align ?? "start"}
        >
          <p className="gc-pop-title">{props.label}</p>
          {props.children(close)}
        </div>
      )}
    </div>
  );
}

/** 单选组里的一项；`value` 是回传值，展示与可访问名可以分开给。 */
export interface RadioChoice {
  value: string;
  label: ReactNode;
  /** `label` 不是纯文本时的可访问名（例如只有示意框的选项）。 */
  ariaLabel?: string;
  hint?: ReactNode;
  disabled?: boolean;
  visual?: ReactNode;
}

/**
 * 命名单选组，供各面板复用。不可选项用 `aria-disabled` 而不是 `disabled`：保持可聚焦与可读，
 * 屏幕阅读器和键盘用户能知道它存在以及为什么点不动（D-010）。
 */
export function RadioChoices(props: {
  label: string;
  value: string;
  choices: readonly RadioChoice[];
  onChange: (value: string) => void;
  layout?: "grid" | "row" | "list" | "strip";
}) {
  return (
    <div
      role="radiogroup"
      aria-label={props.label}
      className="gc-choices"
      data-layout={props.layout ?? "row"}
    >
      {props.choices.map((choice) => (
        <button
          key={choice.value}
          type="button"
          // biome-ignore lint/a11y/useSemanticElements: rich radio tiles (glyph + label + hint) are real buttons in a named radiogroup; a native radio cannot host this content.
          role="radio"
          aria-checked={choice.value === props.value}
          aria-label={choice.ariaLabel}
          aria-disabled={choice.disabled ? "true" : undefined}
          className="gc-choice"
          data-value={choice.value}
          onClick={() => {
            if (!choice.disabled) props.onChange(choice.value);
          }}
        >
          {choice.visual}
          <span className="gc-choice-label">{choice.label}</span>
          {choice.hint && <span className="gc-choice-hint">{choice.hint}</span>}
        </button>
      ))}
    </div>
  );
}
