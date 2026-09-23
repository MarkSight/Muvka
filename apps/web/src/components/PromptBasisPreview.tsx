import type { PromptDependencyManifest, PromptDependencyRequirement } from "@markartland/shared";

export interface PromptBasisPreviewLabels {
  title: string;
  close: string;
  empty: string;
  rawToggle: string;
  requirement: Record<PromptDependencyRequirement, string>;
}

/**
 * D-025: read-only rendering of a `PromptBasisPreview.manifest` — one card per
 * dependency node, evidence text as the heading, `detail` (a human-readable
 * fact rendering, when the node provides one) shown as the primary body.
 * Nodes without `detail` fall back to a collapsed disclosure around `summary`
 * (a truncated JSON audit snippet) rather than surfacing it as primary
 * content, per the no-raw-JSON-in-UI convention.
 */
export function PromptBasisPreviewPanel({
  manifest,
  labels,
  onClose,
}: {
  manifest: PromptDependencyManifest;
  labels: PromptBasisPreviewLabels;
  onClose: () => void;
}) {
  const receiptByNode = new Map(manifest.receipts.map((receipt) => [receipt.nodeId, receipt]));
  return (
    <div className="mx-auto w-full max-w-5xl space-y-2 overflow-hidden rounded border border-edge/70 bg-surface/60 p-3">
      <div className="flex items-center justify-between">
        <span className="font-sans text-xs font-medium text-zinc-300">{labels.title}</span>
        <button type="button" className="btn-ghost px-2 py-0.5 text-[11px]" onClick={onClose}>
          {labels.close}
        </button>
      </div>
      {manifest.nodes.length === 0 ? (
        <p className="text-xs text-zinc-500">{labels.empty}</p>
      ) : (
        <ul className="grid min-w-0 gap-2 md:grid-cols-2">
          {manifest.nodes.map((node) => {
            const receipt = receiptByNode.get(node.id);
            return (
              <li
                key={node.id}
                className="min-w-0 rounded border border-edge/50 bg-surface/40 px-2 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="font-sans font-medium text-zinc-300">
                    {receipt?.evidence || node.source}
                  </span>
                  <span className="chip bg-zinc-800 text-zinc-400">
                    {labels.requirement[node.requirement]}
                  </span>
                </div>
                {node.detail ? (
                  <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-5 text-zinc-400">
                    {node.detail}
                  </p>
                ) : (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-[11px] text-zinc-500">
                      {labels.rawToggle}
                    </summary>
                    <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] leading-5 text-zinc-500">
                      {node.summary}
                    </p>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
