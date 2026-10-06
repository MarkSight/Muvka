"use client";

/**
 * 分支图试玩器：从起点开始，在决策点选一个 choice、在路径段沿出边继续，走到结局停下。
 *
 * 数据通道：只读 props 里的图，不发请求也不写库；试玩结果不落库（history 只活在内存里）。
 * 边界：不修改图，也不做完整性校验（那是 `BranchIntegrityPanel` 的事）。
 * 状态：空图提示、未开始（`currentNodeId` 为 null）、进行中、结局四种。
 * 不变量：`history` 记录走过的节点 id 序列，允许重复——图里有环时可以无限绕，不设步数上限。
 * 响应式：不分档，随面板宽度换行。
 * 动画：只有选择按钮的 `transition-colors`。
 */
import { useI18n } from "@/lib/i18n/provider";
import { ChevronRight, Play, RotateCcw } from "lucide-react";
import { useState } from "react";
import type { BranchGraphData, BranchNode } from "./BranchGraphEditor";

/**
 * 渲染试玩面板：开始/重置按钮、走过的路径、当前节点的可选项。
 *
 * 起点优先取 `type === "start"` 的节点；图里没有 start 时退回第一个节点（旧数据可能缺 start）。
 */
export function BranchSimulator({ graph }: { graph: BranchGraphData }) {
  const { t } = useI18n();
  const [currentNodeId, setCurrentNodeId] = useState<string | null>(null);
  /** 走过的节点 id，按访问顺序；`currentNodeId` 是它的最后一项。 */
  const [history, setHistory] = useState<string[]>([]);

  const startNode = graph.nodes.find((n) => n.type === "start") ?? graph.nodes[0];
  const currentNode = graph.nodes.find((n) => n.id === currentNodeId);

  /** 从起点开始：重置路径为单个起点 id；没有可用节点时什么都不做。 */
  function startSimulation() {
    if (!startNode) return;
    setCurrentNodeId(startNode.id);
    setHistory([startNode.id]);
  }

  /** 走到下一个节点并把 id 追加到路径末尾（重复访问同一个节点也会再记一条）。 */
  function selectChoice(targetNodeId: string) {
    setCurrentNodeId(targetNodeId);
    setHistory((prev) => [...prev, targetNodeId]);
  }

  /** 回到未开始状态：清空当前节点与路径。 */
  function reset() {
    setCurrentNodeId(null);
    setHistory([]);
  }

  if (graph.nodes.length === 0) {
    return <div className="text-14 text-fg-subtle">{t.branchSimulatorEmpty}</div>;
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-14 font-medium text-fg">{t.branchSimulator}</span>
        <div className="flex gap-2">
          {!currentNodeId ? (
            <button type="button" onClick={startSimulation} className="btn btn-secondary btn-sm">
              <Play className="h-3 w-3" />
              {t.branchSimulatePlay}
            </button>
          ) : (
            <button type="button" onClick={reset} className="btn btn-secondary btn-sm">
              <RotateCcw className="h-3 w-3" />
              Reset
            </button>
          )}
        </div>
      </div>

      {/* 已走过的路径：当前节点加粗，其余弱化展示 */}
      {history.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-12 text-fg-subtle">
          {history.map((nodeId, i) => {
            const node = graph.nodes.find((n) => n.id === nodeId);
            return (
              <span key={nodeId} className="flex items-center gap-1">
                {i > 0 && <ChevronRight className="h-3 w-3 text-fg-disabled" />}
                <span
                  className={
                    nodeId === currentNodeId ? "font-medium text-fg-heading" : "text-fg-muted"
                  }
                >
                  {node?.label ?? nodeId}
                </span>
              </span>
            );
          })}
        </div>
      )}

      {/* 当前节点：决策点列 choices，路径段列出边，结局只显示文案 */}
      {currentNode && (
        <div className="rounded-xl border border-line bg-panel p-4">
          <div className="mb-2 text-14 font-medium text-fg">{currentNode.label}</div>

          {currentNode.type === "decision" && currentNode.choices && (
            <div className="space-y-2">
              <div className="text-12 text-fg-subtle">{t.branchChoosePath}</div>
              {currentNode.choices.map((choice) => (
                <button
                  key={choice.id}
                  type="button"
                  onClick={() => selectChoice(choice.targetNodeId)}
                  className="block w-full rounded-lg border border-status-warning-border bg-status-warning-soft px-3 py-2 text-left text-12 text-status-warning-fg transition-colors hover:border-status-warning"
                >
                  {choice.label}
                </button>
              ))}
            </div>
          )}

          {currentNode.type === "segment" && (
            <div className="text-12 text-fg-muted">
              Video segment · {(currentNode.episodeIds ?? []).length} episode(s)
              {/* 路径段用出边继续；边指向的节点已不存在时该条不渲染 */}
              {graph.edges
                .filter((e) => e.from === currentNode.id)
                .map((edge) => {
                  const next = graph.nodes.find((n) => n.id === edge.to);
                  return next ? (
                    <button
                      key={edge.to}
                      type="button"
                      onClick={() => selectChoice(edge.to)}
                      className="mt-2 flex items-center gap-1 text-accent-fg hover:text-accent"
                    >
                      <ChevronRight className="h-3 w-3" />
                      {t.branchContinueTo} {next.label}
                    </button>
                  ) : null;
                })}
            </div>
          )}

          {currentNode.type === "ending" && (
            <div className="rounded-lg border border-status-awaiting-border bg-status-awaiting-soft px-3 py-2 text-12 text-status-awaiting-fg">
              {t.branchEnding} — {currentNode.label}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
