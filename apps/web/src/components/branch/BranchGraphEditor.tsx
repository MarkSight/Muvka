"use client";

/**
 * 互动视频分支图的编辑器：维护决策点、选择与路径段组成的 DAG。
 *
 * 数据通道：整张图以 JSON 存进 `script_workspace`（kind 为 `branch_graph`）；
 *   query key `["workspace", projectId, "branch_graph"]` 与分支地图页共用（只存解析后的图），
 *   写入走 `PUT /api/projects/[projectId]/workspaces/branch_graph`，成功后失效同一 key。
 *   PUT 必须带 `expectedVersion`（已有文档缺它会 400）：版本号由本组件自己的子 key
 *   `[..., "branch_graph", "editor"]` 随图一起读取，保存成功后以响应里的 version 更新。
 * 边界：只改图结构（加决策点、加路径、删除、标结局）。完整性校验与 JSON 导出在
 *   `BranchIntegrityPanel`，试玩在 `BranchSimulator`，剧本集与视频生成不在本文件。
 *   与无限画布不同：这些节点只存在于 JSON 文档里，不写业务行，也没有
 *   `assets/derivedAssets → storyboards → videoTracks` 的方向约束。
 * 不变量：节点 id 由 `dp_`/`seg_`/`ch_` 前缀加 `Date.now()` 生成，只在连续操作内够用；
 *   删除节点必须同时过滤掉以它为 from/to 的边，否则完整性校验会报孤儿节点。
 * 状态：只有 loading（骨架闪烁）与空图两种；读取失败或 JSON 解析失败都退回空图，界面不呈现错误。
 * 响应式：不分档，节点容器 flex-wrap，窄屏换行而不是横向滚动。
 * 动画：`animate-pulse` 与 `transition-colors` 两个 CSS 类动画，无 JS 常驻动画。
 */
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GitBranch, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";

/**
 * 分支图里的一个节点。
 *
 * 图整体序列化进 workspace content，字段没有服务端 schema 校验，读取端要自己容错。
 */
export interface BranchNode {
  /** 节点 id，见文件头的不变量；调用方不得假定可解析出时间或序号。 */
  id: string;
  /** 节点角色：起点、决策点、路径段、结局；`start` 只应由初始数据提供，界面不新增。 */
  type: "start" | "decision" | "segment" | "ending";
  label: string;
  /** 仅 decision 节点：可选的分支。 */
  choices?: BranchChoice[];
  /** 仅 segment 节点：关联的 `script_episodes` 数字 id。 */
  episodeIds?: number[];
  /** 距起点的层数，越大越靠后；由编辑操作维护，不是服务端字段。 */
  depth: number;
}

/** 一个分支选项；`targetNodeId` 指向被选中的下游节点，目标不存在时按无效边处理。 */
export interface BranchChoice {
  id: string;
  label: string;
  /** 选择走到的节点 id。 */
  targetNodeId: string;
}

/** 一条有向边；`choiceId` 只在「决策点 → 路径段」这类因选择产生的边上出现。 */
export interface BranchEdge {
  from: string;
  to: string;
  choiceId?: string;
}

/** 整张分支图的序列化形状，也是 `branch_graph` workspace 的 content 结构。 */
export interface BranchGraphData {
  nodes: BranchNode[];
  edges: BranchEdge[];
}

/** 空图常量：首次读取、解析失败与加载中都用它兜底，因此不要就地修改它的数组。 */
const EMPTY_GRAPH: BranchGraphData = { nodes: [], edges: [] };

/**
 * 渲染分支图编辑器：加决策点、给决策点加路径、切换结局、删除节点。
 *
 * 所有写操作都是「读当前图 → 改一份新对象 → `saveGraph.mutate`」，没有并发守卫；
 * 连续快速点击会以最后一次 PUT 的结果为准。
 */
export function BranchGraphEditor({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  // 最近一次读取 / 保存得到的版本；用 ref 是为了连续两次保存之间不必等重新渲染。
  const versionRef = useRef(0);
  const graphKey = ["workspace", projectId, "branch_graph"] as const;

  // content 为空或 JSON 坏掉都返回空图：解析失败不该让编辑器崩掉。
  const graphQuery = useQuery({
    queryKey: [...graphKey, "editor"],
    queryFn: () =>
      api<{ workspace?: { content: string; version?: number } | null }>(
        `/api/projects/${projectId}/workspaces/branch_graph`,
      ).then((res) => {
        versionRef.current = res.workspace?.version ?? 0;
        if (!res.workspace?.content) return EMPTY_GRAPH;
        try {
          return JSON.parse(res.workspace.content) as BranchGraphData;
        } catch {
          return EMPTY_GRAPH;
        }
      }),
  });

  const graph = graphQuery.data ?? EMPTY_GRAPH;
  const layers = new Map<number, BranchNode[]>();
  for (const node of graph.nodes) {
    const siblings = layers.get(node.depth);
    if (siblings) siblings.push(node);
    else layers.set(node.depth, [node]);
  }

  // 整图覆盖写（content 是美化后的 JSON）；成功后记下新版本并失效同一 key 让编辑器重读。
  const saveGraph = useMutation({
    mutationFn: (data: BranchGraphData) =>
      api<{ version?: number }>(`/api/projects/${projectId}/workspaces/branch_graph`, {
        method: "PUT",
        json: { content: JSON.stringify(data, null, 2), expectedVersion: versionRef.current },
      }),
    onSuccess: (res) => {
      if (typeof res.version === "number") versionRef.current = res.version;
      setSaveNotice(null);
      queryClient.invalidateQueries({ queryKey: graphKey });
    },
    onError: (error) => {
      // 版本冲突：别处已改过图，重读最新版本并提示用户重做；其他错误只给通用提示，不露原码。
      const conflict = error instanceof Error && error.message === "version_conflict";
      setSaveNotice(conflict ? t.branchSaveConflict : t.branchSaveFailed);
      if (conflict) queryClient.invalidateQueries({ queryKey: graphKey });
    },
  });

  /**
   * 新增一个决策点，depth 取现有最大 depth + 1。
   *
   * 名字里的序号按现有 decision 数量算，只用于展示，删除节点后会出现重号；
   * 前缀用独立词条，不借用按钮文案（否则节点名会是「Add decision point 1」）。
   */
  function addDecisionPoint() {
    const maxDepth = graph.nodes.reduce((max, n) => Math.max(max, n.depth), 0);
    const newNode: BranchNode = {
      id: `dp_${Date.now()}`,
      type: "decision",
      label: `${t.branchDecisionName} ${graph.nodes.filter((n) => n.type === "decision").length + 1}`,
      choices: [],
      depth: maxDepth + 1,
    };
    const updated = { ...graph, nodes: [...graph.nodes, newNode] };
    saveGraph.mutate(updated);
  }

  /**
   * 给一个节点追加「路径段」子节点，并在父节点上补一条 choice。
   *
   * 父节点不存在时 depth 按 0 处理；一次调用同时改节点与边，落库仍是整图 JSON。
   */
  function addPath(fromNodeId: string) {
    const newNode: BranchNode = {
      id: `seg_${Date.now()}`,
      type: "segment",
      label: `${t.branchAddPath}`,
      episodeIds: [],
      depth: (graph.nodes.find((n) => n.id === fromNodeId)?.depth ?? 0) + 1,
    };
    const choice: BranchChoice = {
      id: `ch_${Date.now()}`,
      label: `${t.branchChoiceLabel}`,
      targetNodeId: newNode.id,
    };
    const updatedNodes = graph.nodes.map((n) =>
      n.id === fromNodeId ? { ...n, choices: [...(n.choices ?? []), choice] } : n,
    );
    const updated: BranchGraphData = {
      nodes: [...updatedNodes, newNode],
      edges: [...graph.edges, { from: fromNodeId, to: newNode.id, choiceId: choice.id }],
    };
    saveGraph.mutate(updated);
  }

  /**
   * 删除节点及所有与之相连的边；删的是当前选中的节点时同时清掉选中态。
   *
   * 只删边不删下游节点，因此被删决策点的子路径会变成无入边的孤儿，由完整性面板报出。
   */
  function removeNode(nodeId: string) {
    const updated: BranchGraphData = {
      nodes: graph.nodes.filter((n) => n.id !== nodeId),
      edges: graph.edges.filter((e) => e.from !== nodeId && e.to !== nodeId),
    };
    saveGraph.mutate(updated);
    if (selectedNode === nodeId) setSelectedNode(null);
  }

  /**
   * 在 segment 与 ending 之间来回切换；起点没有这个操作（界面上不给 start 渲染按钮）。
   */
  function toggleEnding(nodeId: string) {
    const updatedNodes = graph.nodes.map((n) =>
      n.id === nodeId
        ? { ...n, type: (n.type === "ending" ? "segment" : "ending") as BranchNode["type"] }
        : n,
    );
    saveGraph.mutate({ ...graph, nodes: updatedNodes });
  }

  /**
   * §2.4 登记语义色：DAG 节点按**分支角色**着色，不复用状态五态。
   * `start` → success（起点，绿）；`decision` → warning（需决策，琥珀）；
   * `segment` → accent（普通路径段，信息蓝）；`ending` → awaiting（结局，青）。
   * 底一律用同语义 `-soft`，边用 `-border`，与「状态点 solid + 状态 chip」的
   * 语义色用法一致。
   */
  const nodeTypeStyles: Record<BranchNode["type"], string> = {
    start: "border-status-success-border bg-status-success-soft",
    decision: "border-status-warning-border bg-status-warning-soft",
    segment: "border-accent bg-accent-soft",
    ending: "border-status-awaiting-border bg-status-awaiting-soft",
  };

  if (graphQuery.isLoading) {
    return <div className="animate-pulse text-14 text-fg-subtle">{t.loading}</div>;
  }

  return (
    <div className="space-y-4">
      {saveNotice && (
        <p role="alert" className="text-12 text-status-danger">
          {saveNotice}
        </p>
      )}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-14 text-fg-muted">
          <GitBranch className="h-4 w-4" />
          <span>{t.branchGraphEditor}</span>
        </div>
        {/* 空图时画布占位是唯一的主入口，页头不再重复。 */}
        {graph.nodes.length > 0 && (
          <button type="button" onClick={addDecisionPoint} className="btn btn-secondary btn-sm">
            <Plus className="h-3 w-3" />
            {t.branchAddDecision}
          </button>
        )}
      </div>

      {/* 节点区：按 depth 升序展示；空图显示唯一的新增入口 */}
      <div className="min-h-[300px] rounded-xl border border-line bg-panel p-4">
        {graph.nodes.length === 0 ? (
          <div className="flex h-64 items-center justify-center">
            <button type="button" onClick={addDecisionPoint} className="btn btn-secondary btn-sm">
              <Plus className="h-3 w-3" />
              {t.branchAddDecision}
            </button>
          </div>
        ) : (
          <div className="branch-layers">
            {Array.from(layers)
              .sort(([a], [b]) => a - b)
              .map(([depth, nodes]) => (
                <section className="branch-layer" key={depth}>
                  <h3>
                    {t.branchDepth} {depth}
                  </h3>
                  {nodes.map((node) => (
                    // 卡片自身带操作按钮，不能再是 <button>（按钮不能嵌套）。选中态由一张
                    // 铺满卡片的 <button> 承担，放在内容下层，键盘仍可聚焦与操作。
                    <div
                      key={node.id}
                      className={`group relative rounded-xl border px-3 py-2 text-12 transition-colors ${
                        nodeTypeStyles[node.type]
                      } ${selectedNode === node.id ? "border-accent ring-1 ring-accent" : ""}`}
                    >
                      <button
                        type="button"
                        aria-pressed={selectedNode === node.id}
                        onClick={() => setSelectedNode(node.id)}
                        className="absolute inset-0 cursor-pointer rounded-xl"
                      >
                        <span className="sr-only">{node.label}</span>
                      </button>
                      <div className="pointer-events-none relative font-medium text-fg">
                        {node.label}
                      </div>
                      <div className="pointer-events-none relative mt-0.5 text-10 text-fg-subtle">
                        {node.type === "decision" && `${node.choices?.length ?? 0} choices`}
                        {node.type === "segment" && `${node.episodeIds?.length ?? 0} episodes`}
                        {node.type === "ending" && t.branchEnding}
                      </div>
                      {/* 操作和节点同时可见，手机与键盘均可访问。 */}
                      <div className="branch-node-actions relative z-10 flex gap-1">
                        {node.type === "decision" && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              addPath(node.id);
                            }}
                            className="rounded-keycap bg-accent p-0.5 text-overlay-fg"
                            title={t.branchAddPath}
                          >
                            <Plus className="h-2.5 w-2.5" />
                          </button>
                        )}
                        {node.type !== "start" && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleEnding(node.id);
                            }}
                            className="rounded-keycap bg-status-awaiting p-0.5 text-overlay-fg"
                            title={t.branchEnding}
                          >
                            <GitBranch className="h-2.5 w-2.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeNode(node.id);
                          }}
                          className="rounded-keycap bg-status-destructive p-0.5 text-destructive-fg"
                          aria-label={t.delete}
                        >
                          <Trash2 className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </section>
              ))}
          </div>
        )}
      </div>

      {/* 统计行：只在有连线时显示，不计入节点区的布局高度 */}
      {graph.edges.length > 0 && (
        <div className="text-12 text-fg-subtle">
          {graph.edges.length} connections ·{" "}
          {graph.nodes.filter((n) => n.type === "decision").length}{" "}
          {t.branchAddDecision.toLowerCase()}
        </div>
      )}
    </div>
  );
}
