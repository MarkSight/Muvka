"use client";

/**
 * 分支图完整性面板：报错项（死路、孤儿节点、没有结局）与提醒项（决策点只给一个选择），
 * 并把整图导出成游戏引擎可读的 JSON 文件。
 *
 * 数据通道：只读 `BranchGraphEditor` 传进来的图，不发请求、不写库；导出在浏览器里生成 Blob。
 * 边界：不修改图；校验规则只覆盖结构性错误（见 `checkIntegrity`），不查剧情或时长。
 * 状态：空图显示占位符；有 error 判为不通过（danger），否则通过（success）；warning 单独列出。
 * 响应式：不分档，随所在面板宽度收缩。
 * 动画：无（状态切换只换类名）。
 */
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { AlertTriangle, CheckCircle2, Download } from "lucide-react";
import { useMemo } from "react";
import type { BranchGraphData } from "./BranchGraphEditor";

interface IntegrityIssue {
  level: "error" | "warning";
  message: string;
  /** 问题所属节点；「没有结局」这类整图问题不带节点 id。 */
  nodeId?: string;
}

/**
 * 渲染校验结果与导出按钮；`passed` 只看 error，warning 不影响通过。
 */
export function BranchIntegrityPanel({ graph }: { graph: BranchGraphData }) {
  const { t } = useI18n();

  const issues = useMemo(() => checkIntegrity(graph, t), [graph, t]);
  const errors = issues.filter((i) => i.level === "error");
  const warnings = issues.filter((i) => i.level === "warning");
  const passed = errors.length === 0;

  /**
   * 下载 `branch-graph.json`：包一层 `{ version: 1, exportedAt, graph }`，version 供引擎侧做兼容判断。
   *
   * 只在浏览器内生成 Blob 与临时 URL，不经服务端；导出的图是当前内存里的版本，可能尚未落库。
   */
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

      {/* 状态行：空图占位、通过、不通过三选一 */}
      {graph.nodes.length === 0 ? (
        <div className="text-12 text-fg-subtle">—</div>
      ) : passed ? (
        <output className="flex items-center gap-2 rounded-lg border border-status-success-border bg-status-success-soft px-3 py-2 text-12 text-status-success-fg">
          <CheckCircle2 className="h-3.5 w-3.5" />
          {t.branchIntegrityPass}
        </output>
      ) : (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-12 text-status-danger-fg"
        >
          <AlertTriangle className="h-3.5 w-3.5" />
          {t.branchIntegrityFail}
        </div>
      )}

      {/* 三项固定检查：✓/✗ 靠 error 文案里的英文关键词回判（dead/orphan/ending），
          换成中文或日文词典时不会命中。 */}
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

      {/* 提醒项：不影响通过与否，逐条列出 */}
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

/**
 * 检查整图的结构问题，返回 error 与 warning 混在一起的列表，由调用方按 level 分流。
 *
 * 规则：非 ending/start 且没有出边 = 死路；非 start 且没有入边 = 孤儿；
 *   节点数 > 1 时至少要有一个 ending；decision 少于 2 个 choice 只算 warning。
 * decision 的 choices 与 edges 是两套记录，choices 指向真实节点时也计为出边，
 *   因此只有 choices、没有对应 edges 的图不会被误报成死路。
 * 空图直接返回空数组。
 */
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

  // 决策点的 choices 与 edges 是两套记录，这里把 choices 也补进出边统计。
  for (const node of graph.nodes) {
    if (node.choices) {
      for (const choice of node.choices) {
        if (!outgoingMap.has(node.id)) outgoingMap.set(node.id, 0);
        // 只有指向真实存在节点的 choice 才算一条有效出边。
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

    // 死路：非结局、非起点的节点没有任何出边。
    if (node.type !== "ending" && node.type !== "start" && outgoing === 0) {
      issues.push({
        level: "error",
        message: `${t.branchDeadEnd}: "${node.label}"`,
        nodeId: node.id,
      });
    }

    // 孤儿：除起点外没有任何入边；起点本来就允许没有入边。
    if (node.id !== startNode?.id && incoming === 0 && node.type !== "start") {
      issues.push({
        level: "error",
        message: `${t.branchOrphanNode}: "${node.label}"`,
        nodeId: node.id,
      });
    }
  }

  // 至少要有一个结局；只有单个节点时不报，避免刚加完第一个决策点就红。
  const endings = graph.nodes.filter((n) => n.type === "ending");
  if (endings.length === 0 && graph.nodes.length > 1) {
    issues.push({
      level: "error",
      message: t.branchNoEndings,
    });
  }

  // 提醒：决策点只给一个（或没有）选择，玩法上退化成单线。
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
