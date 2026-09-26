/**
 * 画布快捷键浮层：方向键移动、Tab 循环、? 开关、Delete 删除四组说明。
 *
 * 数据通道：全部文案由调用方 `InfiniteCanvas.tsx` 组装成 `labels` 传入，本组件不读 i18n。
 * 边界：只负责展示与关闭；快捷键的实际处理在调用方的键盘监听里，浮层本身不绑定按键。
 * 状态：无；是否渲染由调用方决定（不渲染即关闭）。
 * 响应式：不分档；固定宽 256px，绝对定位在画布右上角。
 * 动画：无。
 * 不变量：被 `CanvasVisualContract.test.tsx` 按源码文本与渲染结果扫描——
 *   源码不得出现带尺寸后缀的 shadow 或任意值 shadow；键帽必须用 `rounded-keycap`，
 *   渲染出的键帽恰好 4 个，浮层用 `rounded-xl` 与登记阴影。
 */

/** 浮层里的六段文案；全部由调用方提供，便于复用调用方的 i18n 结果。 */
export interface CanvasShortcutLabels {
  title: string;
  move: string;
  cycle: string;
  toggle: string;
  delete: string;
  close: string;
}

/**
 * 渲染浮层本体（原生 `<dialog open>`，非模态：不做焦点陷阱，点画布仍可操作）。
 */
export function CanvasShortcutOverlay({
  labels,
  onClose,
}: {
  labels: CanvasShortcutLabels;
  onClose: () => void;
}) {
  return (
    <dialog
      open
      data-testid="canvas-shortcut-overlay"
      className="absolute right-3 top-12 z-40 w-64 rounded-xl border border-line bg-panel p-3 text-12 shadow-menu"
      aria-label={labels.title}
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="flex-1 font-medium text-fg-heading">{labels.title}</span>
        <button
          type="button"
          className="btn-ghost btn-xs"
          onClick={onClose}
          aria-label={labels.close}
        >
          ×
        </button>
      </div>
      <dl className="space-y-1 text-fg-muted">
        <div className="flex justify-between gap-3">
          <dt className="font-mono text-fg">
            <kbd className="rounded-keycap border border-line bg-chip px-1 py-0.5">↑ ↓ ← →</kbd>
          </dt>
          <dd>{labels.move}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="font-mono text-fg">
            <kbd className="rounded-keycap border border-line bg-chip px-1 py-0.5">Tab / ⇧Tab</kbd>
          </dt>
          <dd>{labels.cycle}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="font-mono text-fg">
            <kbd className="rounded-keycap border border-line bg-chip px-1 py-0.5">?</kbd>
          </dt>
          <dd>{labels.toggle}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="font-mono text-fg">
            <kbd className="rounded-keycap border border-line bg-chip px-1 py-0.5">Delete</kbd>
          </dt>
          <dd>{labels.delete}</dd>
        </div>
      </dl>
    </dialog>
  );
}
