"use client";

import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { AlertTriangle, CheckCircle2, Download } from "lucide-react";
import { useMemo } from "react";
import type { BranchGraphData } from "./BranchGraphEditor";

interface IntegrityIssue {
  level: "error" | "warning";
  message: string;
  nodeId?: string;
}

/**
 * Branch integrity panel — validates the branch graph for common issues:
 * dead ends (non-ending nodes with no outgoing edges), orphan nodes (no
 * incoming edges and not the start), and missing endings.
 * Also provides JSON export for game engine consumption.
 */
export function BranchIntegrityPanel({ graph }: { graph: BranchGraphData }) {
  const { t } = useI18n();

  const issues = useMemo(() => checkIntegrity(graph, t), [graph, t]);
  const errors = issues.filter((i) => i.level === "error");
  const warnings = issues.filter((i) => i.level === "warning");
  const passed = errors.length === 0;

  function exportJson() {
    const exportData = {
      version: 1,
      exportedAt: new Date().toISOString(),
      graph,
    };
    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "branch-graph.json";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-14 font-medium text-fg">{t.branchIntegrity}</span>
        <button
          type="button"
          onClick={exportJson}
          disabled={graph.nodes.length === 0}
          className="btn btn-secondary btn-sm"
        >
          <Download className="h-3 w-3" />
          {t.branchExport}
        </button>
      </div>

      {/* Status */}
      {graph.nodes.length === 0 ? (
        <div className="text-12 text-fg-subtle">—</div>
      ) : passed ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-status-success-border bg-status-success-soft px-3 py-2 text-12 text-status-success-fg"
        >
          <CheckCircle2 className="h-3.5 w-3.5" />
          {t.branchIntegrityPass}
        </div>
      ) : (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-12 text-status-danger-fg"
        >
          <AlertTriangle className="h-3.5 w-3.5" />
          {t.branchIntegrityFail}
        </div>
      )}

      {/* Checklist */}
      <ul className="space-y-1.5 text-12">
        <li
          className={
            errors.some((e) => e.message.includes("dead"))
              ? "text-status-danger-fg"
              : "text-status-success-fg"
          }
        >
          {errors.some((e) => e.message.includes("dead")) ? "✗" : "✓"} {t.branchNoDeadEnds}
        </li>
        <li
          className={
            errors.some((e) => e.message.includes("orphan"))
              ? "text-status-danger-fg"
              : "text-status-success-fg"
          }
        >
          {errors.some((e) => e.message.includes("orphan")) ? "✗" : "✓"} {t.branchNoOrphans}
        </li>
        <li
          className={
            errors.some((e) => e.message.includes("ending"))
              ? "text-status-danger-fg"
              : "text-status-success-fg"
          }
        >
          {errors.some((e) => e.message.includes("ending")) ? "✗" : "✓"} {t.branchAllEndings}
        </li>
      </ul>

      {/* Warnings */}
      {warnings.length > 0 && (
        <div className="space-y-1">
          {warnings.map((w) => (
            <div key={`${w.nodeId ?? ""}:${w.message}`} className="text-12 text-status-warning-fg">
              ⚠ {w.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function checkIntegrity(graph: BranchGraphData, t: Dict): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  if (graph.nodes.length === 0) return issues;

  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  const outgoingMap = new Map<string, number>();
  const incomingMap = new Map<string, number>();

  for (const edge of graph.edges) {
    outgoingMap.set(edge.from, (outgoingMap.get(edge.from) ?? 0) + 1);
    incomingMap.set(edge.to, (incomingMap.get(edge.to) ?? 0) + 1);
  }

  // Also count choices as outgoing edges for decision nodes
  for (const node of graph.nodes) {
    if (node.choices) {
      for (const choice of node.choices) {
        if (!outgoingMap.has(node.id)) outgoingMap.set(node.id, 0);
        // Choices that point to valid nodes count as outgoing
        if (nodeIds.has(choice.targetNodeId)) {
          outgoingMap.set(node.id, (outgoingMap.get(node.id) ?? 0) + 1);
        }
      }
    }
  }

  const startNode = graph.nodes.find((n) => n.type === "start");

  for (const node of graph.nodes) {
    const outgoing = outgoingMap.get(node.id) ?? 0;
    const incoming = incomingMap.get(node.id) ?? 0;

    // Dead end: non-ending node with no outgoing edges
    if (node.type !== "ending" && node.type !== "start" && outgoing === 0) {
      issues.push({
        level: "error",
        message: `${t.branchDeadEnd}: "${node.label}"`,
        nodeId: node.id,
      });
    }

    // Orphan: no incoming edges and not the start node
    if (node.id !== startNode?.id && incoming === 0 && node.type !== "start") {
      issues.push({
        level: "error",
        message: `${t.branchOrphanNode}: "${node.label}"`,
        nodeId: node.id,
      });
    }
  }

  // Check that at least one ending exists
  const endings = graph.nodes.filter((n) => n.type === "ending");
  if (endings.length === 0 && graph.nodes.length > 1) {
    issues.push({
      level: "error",
      message: t.branchNoEndings,
    });
  }

  // Warning: decision node with only 1 choice
  for (const node of graph.nodes) {
    if (node.type === "decision" && (node.choices?.length ?? 0) < 2) {
      issues.push({
        level: "warning",
        message: `${t.branchFewChoices}: "${node.label}"`,
        nodeId: node.id,
      });
    }
  }

  return issues;
}
