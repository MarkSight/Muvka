/**
 * 提示词依赖清单的只读预览面板：每个依赖节点一张卡，展示强度、证据与可读描述。
 *
 * UI owner：依赖清单的呈现；清单数据与回执由服务端 `promptGeneration` 产出，经生产页的查询下发。
 * 数据通道：`manifest` props（`PromptDependencyManifest`）+ 调用方拼好的 `labels`，本组件不发请求、不改数据。
 * 渲染状态：`nodes` 为空显示 `labels.empty`（面板本身仍显示）。
 * 响应式：≥768px（`md`）起卡片排两列，窄屏单列；无动画。
 * 依赖节点与消费回执的契约见 `docs/designs/2026-06-22-unified-prompt-authoring-design.md`。
 */
import type { PromptDependencyManifest, PromptDependencyRequirement } from "@markartland/shared";

/** 面板文案由调用方传入（生产页从 `t.promptBasisPreview*` 取），组件内不查 i18n。 */
export interface PromptBasisPreviewLabels {
  title: string;
  close: string;
  empty: string;
  rawToggle: string;
  /** 依赖强度档位文案，键与 `PromptDependencyRequirement` 一一对应。 */
  requirement: Record<PromptDependencyRequirement, string>;
}

/**
 * 提示词依赖清单的只读预览：每个依赖节点一张卡，回执证据作标题，`detail` 作正文。
 *
 * 节点没有 `detail` 时把 `summary`（截断的 JSON 审计片段）收进折叠区，不当作正文展示——
 * 界面不直接铺原始 JSON。节点与回执按 `nodeId` 对齐，缺回执时退回节点自己的 `source`。
 * 纯展示组件：不发请求、不改数据，`onClose` 只通知调用方收起面板。
 * 依赖节点与消费回执的契约见 `docs/designs/2026-06-22-unified-prompt-authoring-design.md`。
 * 响应式：≥768px（`md`）起卡片排两列，窄屏单列；无动画。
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
  // 回执按 nodeId 建索引；节点数不多，映射一次比每张卡再扫一遍 receipts 便宜。
  const receiptByNode = new Map(manifest.receipts.map((receipt) => [receipt.nodeId, receipt]));
  return (
    <div className="mx-auto w-full max-w-5xl space-y-2 overflow-hidden rounded-xl border border-line bg-surface/60 p-3">
      <div className="flex items-center justify-between">
        <span className="font-sans text-xs font-medium text-zinc-300">{labels.title}</span>
        <button type="button" className="btn-ghost btn-xs" onClick={onClose}>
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
                className="min-w-0 rounded-lg border border-line/50 bg-surface/40 px-2 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-11">
                  <span className="font-sans font-medium text-zinc-300">
                    {receipt?.evidence || node.source}
                  </span>
                  <span className="chip bg-zinc-800 text-zinc-400">
                    {labels.requirement[node.requirement]}
                  </span>
                </div>
                {node.detail ? (
                  <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-11 leading-5 text-zinc-400">
                    {node.detail}
                  </p>
                ) : (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-11 text-zinc-500">
                      {labels.rawToggle}
                    </summary>
                    <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-10 leading-5 text-zinc-500">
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
