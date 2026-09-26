export interface CanvasShortcutLabels {
  title: string;
  move: string;
  cycle: string;
  toggle: string;
  delete: string;
  close: string;
}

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
