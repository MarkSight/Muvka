"use client";

import { useI18n } from "@/lib/i18n/provider";
import { ChevronRight, Play, RotateCcw } from "lucide-react";
import { useState } from "react";
import type { BranchGraphData, BranchNode } from "./BranchGraphEditor";

/**
 * Branch simulator — allows users to "play through" the branch graph by
 * selecting choices at decision points, simulating the interactive video
 * experience. Shows the current path and allows reset.
 */
export function BranchSimulator({ graph }: { graph: BranchGraphData }) {
  const { t } = useI18n();
  const [currentNodeId, setCurrentNodeId] = useState<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);

  const startNode = graph.nodes.find((n) => n.type === "start") ?? graph.nodes[0];
  const currentNode = graph.nodes.find((n) => n.id === currentNodeId);

  function startSimulation() {
    if (!startNode) return;
    setCurrentNodeId(startNode.id);
    setHistory([startNode.id]);
  }

  function selectChoice(targetNodeId: string) {
    setCurrentNodeId(targetNodeId);
    setHistory((prev) => [...prev, targetNodeId]);
  }

  function reset() {
    setCurrentNodeId(null);
    setHistory([]);
  }

  if (graph.nodes.length === 0) {
    return <div className="text-14 text-fg-subtle">{t.branchAddDecision}</div>;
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

      {/* Path history */}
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

      {/* Current node state */}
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
              {/* Find outgoing edges */}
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
