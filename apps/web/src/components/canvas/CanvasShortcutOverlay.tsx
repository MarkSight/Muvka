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
      className="absolute right-3 top-12 z-40 w-64 rounded-md border border-edge bg-panel p-3 text-xs shadow-xl"
      aria-label={labels.title}
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="flex-1 font-semibold text-white">{labels.title}</span>
        <button
          type="button"
          className="btn-ghost px-1.5 py-0.5"
          onClick={onClose}
          aria-label={labels.close}
        >
          ×
        </button>
      </div>
      <dl className="space-y-1 text-zinc-400">
        <div className="flex justify-between gap-3">
          <dt className="font-mono text-zinc-200">↑ ↓ ← →</dt>
          <dd>{labels.move}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="font-mono text-zinc-200">Tab / ⇧Tab</dt>
          <dd>{labels.cycle}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="font-mono text-zinc-200">?</dt>
          <dd>{labels.toggle}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="font-mono text-zinc-200">Delete</dt>
          <dd>{labels.delete}</dd>
        </div>
      </dl>
    </dialog>
  );
}
