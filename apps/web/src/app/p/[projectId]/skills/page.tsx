"use client";

/**
 * 系统级技能管理页：浏览技能包树，查看单个技能的元数据与内置资源，启停、编辑与新建技能。
 *
 * 边界（D-024）：读写的是系统级技能目录（`/api/skills`），不按项目隔离——页面虽然挂在 `/p/[projectId]`
 * 下，URL 里的 `projectId` 不参与任何请求。读取只要登录；新建、保存、启停与资源读写要求系统管理员，
 * 非管理员点得动按钮，失败后只看得到统一的操作失败提示。
 *
 * 数据通道：`["skills"]` 一份查询同时给出 `skills` / `tree` / `diagnostics`；打开资源面板时按需拉
 * `["skillResources", name]`。写操作成功后失效这两份 query，页面不维护技能列表的本地副本。
 *
 * 状态集合：没有整页错误态——查询失败表现为空树与空详情；写失败走统一的 `t.operationFailed` 提示条。
 * 加载中沿用查询自身的 `isFetching` 与空面板，不做骨架屏。
 *
 * 响应式：包树与详情用 `lg:grid-cols-[320px_minmax(0,1fr)]` 两列，`lg` 以下堆叠成上下两块。
 *
 * 动画：无自研 keyframes，只有按钮与行上的 hover 过渡。
 *
 * 不变量：
 *   1. 展开状态只记节点 id 集合，过滤态强制全展开（见 `./skillTree`）；
 *   2. 被 `skills/skillTreeLayout.test.ts` 按源码文本扫描：行密度与启用开关的标记属性必须保留，
 *      详情面板区域不得再出现 `type="checkbox"` 或启停文案 key。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  skillDescription,
  skillExecutionLabel,
  skillItemTitle,
  skillPackageLabel,
  skillRowLabels,
} from "./skillDisplay";
import { isSkillToggleVisible, visibleSkillTreeChildren } from "./skillTree";

/** `/api/skills` 返回的技能元数据；`searchText` 是名字、描述、执行方式与正文拼成的检索文本。 */
interface SkillMeta {
  name: string;
  description: string;
  execution: "inject" | "subagent";
  enabled: boolean;
  builtin: boolean;
  searchText: string;
  files?: string[];
  relativePath?: string;
  packagePath?: string;
  isOverview?: boolean;
  hasChildSkills?: boolean;
  allowedTools?: string[];
  disallowedTools?: string[];
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  model?: string;
  effort?: string;
  paths?: string[];
  shell?: string;
  resources?: {
    scripts: string[];
    references: string[];
    assets: string[];
  };
}

/** 技能加载诊断；`warning` 只提示，`error` 表示这个技能不可用。 */
interface SkillDiagnostic {
  path: string;
  severity: "warning" | "error";
  code: string;
  message: string;
  /** 归属技能名；目录级诊断没有归属，key 为空串。 */
  skillName?: string;
}

/** 技能目录里的一个内置资源文件。 */
interface SkillResourceEntry {
  kind: "scripts" | "references" | "assets";
  path: string;
  /** 文件大小，单位 bytes，由服务端在列目录时读出。 */
  size: number;
}

/** 左侧技能树的节点；`skillName` 有值表示这一行代表某个技能（overview 行也有）。 */
interface SkillTreeNode {
  id: string;
  label: string;
  type: "directory" | "overview" | "skill" | "file";
  path: string;
  skillName?: string;
  description?: string;
  enabled?: boolean;
  builtin?: boolean;
  children: SkillTreeNode[];
}

/** 项目布局主区自带 `p-3 sm:p-6` 内边距；工具行要通栏，用负外边距抵掉。 */

/**
 * 技能管理页面：持有技能列表与技能资源两份查询。
 *
 * 编辑状态由 `editing`（当前技能名）与 `creating`（新建草稿）两个标记表达，二者互斥；切换技能时会
 * 清掉资源面板的选中项与草稿，避免把上一个技能的正文存到新技能上。
 */
export default function SkillsPage() {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  // 删除内置资源走应用内确认（destructive）；打开技能/资源失败写进页面顶部的提示条，不再静默。
  const { confirm, dialog } = useConfirm();
  const [editing, setEditing] = useState<string | null>(null);
  const [raw, setRaw] = useState("");
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState("");
  const [openFailed, setOpenFailed] = useState(false);
  const [resourcePath, setResourcePath] = useState("references/notes.md");
  const [resourceContent, setResourceContent] = useState("");
  const [selectedResource, setSelectedResource] = useState<string | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => new Set());

  const skills = useQuery({
    queryKey: ["skills"],
    queryFn: () =>
      api<{ skills: SkillMeta[]; tree: SkillTreeNode[]; diagnostics: SkillDiagnostic[] }>(
        "/api/skills",
      ),
  });

  // 失败提示交给 AppProviders 的全局 mutation `onError`（notify toast），这里不再各自覆盖。
  const toggle = useMutation({
    mutationFn: ({ name, enabled }: { name: string; enabled: boolean }) =>
      api(`/api/skills/${name}`, { method: "PATCH", json: { enabled } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["skills"] }),
  });

  const save = useMutation({
    mutationFn: () => api(`/api/skills/${editing}`, { method: "PUT", json: { raw } }),
    onSuccess: () => {
      setEditing(null);
      queryClient.invalidateQueries({ queryKey: ["skills"] });
    },
  });

  const resources = useQuery({
    queryKey: ["skillResources", editing],
    enabled: !!editing,
    queryFn: () => api<{ resources: SkillResourceEntry[] }>(`/api/skills/${editing}/resources`),
  });

  const saveResource = useMutation({
    mutationFn: () =>
      api(`/api/skills/${editing}/resources/${encodeResourcePath(resourcePath)}`, {
        method: "PUT",
        json: { content: resourceContent },
      }),
    onSuccess: () => {
      setSelectedResource(resourcePath);
      queryClient.invalidateQueries({ queryKey: ["skillResources", editing] });
      queryClient.invalidateQueries({ queryKey: ["skills"] });
    },
  });

  const deleteResource = useMutation({
    mutationFn: (path: string) =>
      api(`/api/skills/${editing}/resources/${encodeResourcePath(path)}`, { method: "DELETE" }),
    onSuccess: (_data, path) => {
      if (selectedResource === path) {
        setSelectedResource(null);
        setResourceContent("");
      }
      queryClient.invalidateQueries({ queryKey: ["skillResources", editing] });
      queryClient.invalidateQueries({ queryKey: ["skills"] });
    },
  });

  /**
   * 打开技能编辑器：先取原文再切状态。
   *
   * 请求失败时不再向上抛（调用方树节点点击没有接），改为点亮页面顶部提示条；成功后清掉失败态，
   * 并必须把 `creating` 归位，否则新建面板会和编辑面板同时存在。资源面板的选中项与草稿在这里
   * 清空，避免串到另一个技能上。
   */
  async function openEditor(name: string) {
    try {
      const data = await api<{ raw: string }>(`/api/skills/${name}`);
      setRaw(data.raw);
      setEditing(name);
      setCreating(false);
      setSelectedResource(null);
      setSelectedFilePath(null);
      setResourcePath("references/notes.md");
      setResourceContent("");
      setOpenFailed(false);
    } catch {
      setOpenFailed(true);
    }
  }

  /** 打开新建面板：铺一份带 frontmatter 骨架的草稿，用户在此基础上补名字与描述。 */
  function openCreate() {
    setRaw(
      "---\nname: my-new-skill\ndescription: Describe what this skill does and when to use it.\nexecution: inject\n---\n\n# Instructions\n\n",
    );
    setEditing(null);
    setCreating(true);
    setSelectedResource(null);
    setSelectedFilePath(null);
    setResourcePath("references/notes.md");
    setResourceContent("");
  }

  function toggleFolder(nodeId: string) {
    setExpandedNodes((current) => {
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }

  /** 从目录打开技能、资源文件或子目录。 */
  function selectTreeNode(node: SkillTreeNode) {
    if (node.skillName) {
      openEditor(node.skillName);
      return;
    }
    if (node.type === "file") {
      setEditing(null);
      setCreating(false);
      setSelectedFilePath(node.path);
      return;
    }
    if (node.children.length) toggleFolder(node.id);
  }

  /** 按相对路径读出一个内置资源并填进资源面板；没有正在编辑的技能时直接返回，失败点亮顶部提示条。 */
  async function openResource(path: string) {
    if (!editing) return;
    try {
      const data = await api<{ content: string }>(
        `/api/skills/${editing}/resources/${encodeResourcePath(path)}`,
      );
      setSelectedResource(path);
      setResourcePath(path);
      setResourceContent(data.content);
      setOpenFailed(false);
    } catch {
      setOpenFailed(true);
    }
  }

  // 新建时在前端拆 frontmatter：服务端的 POST 只收 name/description/execution + 正文，
  // 拆不出来就退化成空名字与 inject，由服务端的校验（名字必须匹配 `[a-z0-9-]+`）给出错误。
  const create = useMutation({
    mutationFn: () => {
      const nameMatch = raw.match(/^name:\s*([a-z0-9-]+)$/m);
      const descMatch = raw.match(/^description:\s*(.+)$/m);
      const execMatch = raw.match(/^execution:\s*(inject|subagent)$/m);
      const body = raw.replace(/^---\n[\s\S]*?\n---\n?/, "");
      return api("/api/skills", {
        method: "POST",
        json: {
          name: nameMatch?.[1] ?? "",
          description: descMatch?.[1] ?? "",
          execution: (execMatch?.[1] as "inject" | "subagent") ?? "inject",
          instructions: body,
        },
      });
    },
    onSuccess: () => {
      setCreating(false);
      queryClient.invalidateQueries({ queryKey: ["skills"] });
    },
  });

  const diagnostics = skills.data?.diagnostics ?? [];
  const diagnosticsBySkill = new Map<string, SkillDiagnostic[]>();
  for (const diagnostic of diagnostics) {
    const key = diagnostic.skillName ?? "";
    const list = diagnosticsBySkill.get(key) ?? [];
    list.push(diagnostic);
    diagnosticsBySkill.set(key, list);
  }

  const normalizedFilter = filter.trim().toLowerCase();
  const skillByName = new Map((skills.data?.skills ?? []).map((skill) => [skill.name, skill]));
  const visibleTree = filterSkillTree(
    skills.data?.tree ?? [],
    normalizedFilter,
    skillByName,
    locale,
  );
  const selectedSkill = editing ? skillByName.get(editing) : undefined;
  const selectedDiagnostics = selectedSkill
    ? (diagnosticsBySkill.get(selectedSkill.name) ?? [])
    : [];

  return (
    <div className="stage-screen skills-screen">
      <PageToolbar
        title={t.skills}
        bleed
        actions={
          <button
            type="button"
            className="btn btn-secondary shrink-0 whitespace-nowrap"
            onClick={openCreate}
          >
            {t.newSkill}
          </button>
        }
      />
      <div className="w-full space-y-4">
        {(openFailed ||
          toggle.isError ||
          save.isError ||
          saveResource.isError ||
          deleteResource.isError ||
          create.isError) && (
          <p role="alert" className="text-14 text-status-danger-fg">
            {openFailed ? t.skillOpenFailed : t.operationFailed}
          </p>
        )}

        {diagnostics.length > 0 && (
          <div className="panel px-4 py-3 text-12 text-fg-muted">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-fg-heading">{t.skillDiagnostics}</span>
              <span className="chip bg-status-warning-soft text-status-warning-fg">
                {diagnostics.filter((diagnostic) => diagnostic.severity === "warning").length}{" "}
                {t.warningsCount}
              </span>
              <span className="chip bg-status-danger-soft text-status-danger-fg">
                {diagnostics.filter((diagnostic) => diagnostic.severity === "error").length}{" "}
                {t.errorsCount}
              </span>
            </div>
          </div>
        )}

        {creating && (
          <div className="panel space-y-2 p-3">
            <div className="flex items-center justify-between">
              <span className="text-14 font-medium text-fg-heading">{t.newSkill}</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn"
                  disabled={save.isPending || create.isPending}
                  onClick={() => create.mutate()}
                >
                  {t.save}
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => {
                    setEditing(null);
                    setCreating(false);
                  }}
                >
                  {t.cancel}
                </button>
              </div>
            </div>
            <textarea
              className="input h-[50vh] w-full font-mono text-12 leading-relaxed"
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
            />
          </div>
        )}

        <div
          className="skill-layout"
          hidden={creating}
          data-reading={!!(selectedSkill || selectedFilePath)}
        >
          <aside className="skill-package-index stage-rail">
            <div className="skill-browser-head">
              <h2 className="stage-section-label">{t.skillPackages}</h2>
              <input
                className="input"
                aria-label={t.searchSkills}
                placeholder={t.searchSkills}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            {visibleTree.length > 0 ? (
              <SkillTree
                nodes={visibleTree}
                selectedSkill={editing}
                selectedFilePath={selectedFilePath}
                skillByName={skillByName}
                expandedNodes={expandedNodes}
                filtering={normalizedFilter.length > 0}
                onSelect={selectTreeNode}
                onToggleExpanded={toggleFolder}
                onToggleEnabled={(name, enabled) => toggle.mutate({ name, enabled })}
                togglePending={toggle.isPending}
              />
            ) : (
              <p className="px-2 py-6 text-14 text-fg-subtle">{t.empty}</p>
            )}
          </aside>

          {(selectedSkill || selectedFilePath) && (
            <div className="stage-card skill-document">
              <button
                type="button"
                className="btn-ghost skill-back"
                onClick={() => {
                  setEditing(null);
                  setSelectedFilePath(null);
                }}
              >
                ← {t.skillPackages}
              </button>
              {selectedSkill ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-14 font-medium text-fg-heading">
                          {selectedSkill.name}
                        </span>
                        <span className="chip bg-chip text-fg-muted">
                          {selectedSkill.isOverview
                            ? "overview"
                            : skillExecutionLabel(selectedSkill.execution, locale)}
                        </span>
                        <span className="chip bg-chip text-fg-muted">
                          {selectedSkill.builtin ? t.builtin : t.custom}
                        </span>
                      </div>
                      <p className="mt-1 truncate text-12 text-fg-subtle">
                        {skillDescription(selectedSkill.name, locale, selectedSkill.description)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        className="btn"
                        disabled={save.isPending}
                        onClick={() => save.mutate()}
                      >
                        {t.save}
                      </button>
                    </div>
                  </div>
                  <details>
                    <summary className="cursor-pointer text-12 text-fg-muted">
                      {t.uiTechnicalDetails}
                    </summary>
                    <SkillMetadata skill={selectedSkill} diagnostics={selectedDiagnostics} />
                  </details>
                  <textarea
                    aria-label={selectedSkill.name}
                    className="input h-[50vh] w-full font-mono text-12 leading-relaxed"
                    value={raw}
                    onChange={(e) => setRaw(e.target.value)}
                  />
                  <details className="skill-resources">
                    <summary className="stage-disclosure-title">{t.bundledResources}</summary>
                    <SkillResourcesPanel
                      resources={resources.data?.resources ?? []}
                      selectedPath={selectedResource}
                      resourcePath={resourcePath}
                      resourceContent={resourceContent}
                      loading={resources.isFetching}
                      saving={saveResource.isPending}
                      deleting={deleteResource.isPending}
                      onOpen={openResource}
                      onPathChange={setResourcePath}
                      onContentChange={setResourceContent}
                      onSave={() => saveResource.mutate()}
                      onDelete={(path) => {
                        void confirm({
                          message: t.skillResourceDeleteConfirm,
                          destructive: true,
                        }).then((ok) => {
                          if (ok) deleteResource.mutate(path);
                        });
                      }}
                    />
                  </details>
                </div>
              ) : selectedFilePath ? (
                <div className="space-y-2 text-14">
                  <h2 className="font-medium text-fg-heading">{selectedFilePath}</h2>
                  <p className="text-12 text-fg-subtle">{t.skillsFileTreeHint}</p>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
      {dialog}
    </div>
  );
}

/**
 * 递归过滤技能树，返回命中的节点及其子树。
 *
 * 命中范围比用户看到的多：节点路径、包展示名、技能标题与技能正文拼成的 `searchText` 都参与匹配，
 * 所以在正文里出现的词也能搜到对应技能。父节点自身不命中但子节点命中时父节点保留，否则命中项会
 * 失去在树里的位置。`filter` 传入前已 trim 并转小写；空过滤直接返回原树（不拷贝）。
 */
function filterSkillTree(
  nodes: SkillTreeNode[],
  filter: string,
  skillByName: Map<string, SkillMeta>,
  locale: "en" | "zh" | "ja",
): SkillTreeNode[] {
  if (!filter) return nodes;
  const out: SkillTreeNode[] = [];
  for (const node of nodes) {
    const skill = node.skillName ? skillByName.get(node.skillName) : undefined;
    const children = filterSkillTree(node.children, filter, skillByName, locale);
    const text = [
      node.label,
      node.skillName ? skillItemTitle(node.skillName, locale) : undefined,
      skillPackageLabel(node.label, locale),
      node.path,
      skill?.searchText,
      node.description,
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    if (text.includes(filter) || children.length > 0) out.push({ ...node, children });
  }
  return out;
}

/**
 * 递归渲染技能树的一层。
 *
 * `depth` 只用来算左内边距（`8 + depth * 14`，单位 px），层级靠缩进表达，不靠嵌套容器。展开/收起由
 * 父级传入的回调改状态；`filtering` 为真时子层强制展开。`onToggleEnabled` 由启用开关触发，
 * 勾选框上的点击会 `stopPropagation`，不会顺带打开编辑器。
 */
function SkillTree({
  nodes,
  selectedSkill,
  selectedFilePath,
  skillByName,
  expandedNodes,
  filtering,
  onSelect,
  onToggleExpanded,
  onToggleEnabled,
  togglePending,
  depth = 0,
}: {
  nodes: SkillTreeNode[];
  selectedSkill: string | null;
  selectedFilePath: string | null;
  skillByName: Map<string, SkillMeta>;
  expandedNodes: ReadonlySet<string>;
  filtering: boolean;
  onSelect: (node: SkillTreeNode) => void;
  onToggleExpanded: (nodeId: string) => void;
  onToggleEnabled: (name: string, enabled: boolean) => void;
  togglePending: boolean;
  depth?: number;
}) {
  const { t, locale } = useI18n();
  return (
    <div className="space-y-0.5" data-skill-depth={depth}>
      {nodes.map((node) => {
        const skill = node.skillName ? skillByName.get(node.skillName) : undefined;
        const selected =
          (node.skillName && node.skillName === selectedSkill) ||
          (node.type === "file" && node.path === selectedFilePath);
        const hasChildren = node.children.length > 0;
        const rowLabels = skillRowLabels(node.skillName ?? "", node.label, locale);
        const expanded = visibleSkillTreeChildren(node.id, expandedNodes, filtering);
        const showToggle =
          !!skill &&
          isSkillToggleVisible({ type: node.type, isOverview: node.type === "overview" });
        return (
          <div key={node.id}>
            <div
              data-skill-tree-row="true"
              data-selected={selected || undefined}
              className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-12 ${
                selected
                  ? "bg-accent-soft text-accent-fg"
                  : "text-fg-muted hover:bg-hover-on-panel hover:text-fg-heading"
              }`}
              style={{ paddingLeft: 8 + depth * 14 }}
            >
              {hasChildren ? (
                <button
                  type="button"
                  className="flex h-3 w-3 shrink-0 items-center justify-center p-0 text-fg-subtle hover:text-fg-heading"
                  aria-label={
                    expanded ? `${t.collapseNode} ${node.label}` : `${t.expandNode} ${node.label}`
                  }
                  aria-expanded={expanded}
                  onClick={() => onToggleExpanded(node.id)}
                >
                  {expanded ? "⌄" : "›"}
                </button>
              ) : (
                <span className="h-3 w-3 shrink-0" aria-hidden="true" />
              )}
              <button
                type="button"
                className="min-w-0 flex-1 truncate p-0 text-left flex items-baseline gap-1.5"
                onClick={() => onSelect(node)}
              >
                {node.skillName ? (
                  <>
                    <span className="truncate">{rowLabels.title}</span>
                    {rowLabels.id && (
                      <span className="shrink-0 text-10 text-fg-subtle font-mono">
                        {rowLabels.id}
                      </span>
                    )}
                  </>
                ) : (
                  <span>{skillPackageLabel(node.label, locale)}</span>
                )}
              </button>
              {showToggle && (
                <input
                  type="checkbox"
                  data-skill-toggle="true"
                  className="m-0 h-3 w-3 shrink-0"
                  aria-label={`Enable ${skill.name}`}
                  checked={skill.enabled}
                  disabled={togglePending}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => onToggleEnabled(skill.name, event.target.checked)}
                />
              )}
            </div>
            {hasChildren && expanded && (
              <SkillTree
                nodes={node.children}
                selectedSkill={selectedSkill}
                selectedFilePath={selectedFilePath}
                skillByName={skillByName}
                expandedNodes={expandedNodes}
                filtering={filtering}
                onSelect={onSelect}
                onToggleExpanded={onToggleExpanded}
                onToggleEnabled={onToggleEnabled}
                togglePending={togglePending}
                depth={depth + 1}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * 把资源相对路径逐段编码后拼回路径。
 *
 * 逐段编码是为了让 `/` 继续当分隔符（整段 `encodeURIComponent` 会把斜杠也转义掉）；
 * 空段（开头、结尾或重复的斜杠造成）在这里丢掉。
 */
function encodeResourcePath(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

/**
 * 技能详情里的「技术细节」折叠区：frontmatter 里非通用字段的只读回显 + 该技能的诊断。
 *
 * 这些值是服务端从技能 SKILL.md 的 frontmatter 解析出的原样字段，本页不做解释也不做本地化；
 * 没有诊断就不渲染诊断块。
 */
function SkillMetadata({
  skill,
  diagnostics,
}: {
  skill: SkillMeta;
  diagnostics: SkillDiagnostic[];
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2 text-12 text-fg-muted">
        {skill.disableModelInvocation && (
          <span className="chip bg-chip text-fg-muted">model invocation disabled</span>
        )}
        {skill.userInvocable === false && (
          <span className="chip bg-chip text-fg-muted">not user invocable</span>
        )}
        {skill.model && <span className="chip bg-chip text-fg-muted">model {skill.model}</span>}
        {skill.effort && <span className="chip bg-chip text-fg-muted">effort {skill.effort}</span>}
        {skill.shell && <span className="chip bg-chip text-fg-muted">shell {skill.shell}</span>}
        {skill.paths?.map((path) => (
          <span key={path} className="chip bg-chip text-fg-muted">
            {path}
          </span>
        ))}
      </div>
      {diagnostics.length > 0 && (
        <div className="space-y-1 rounded-lg border border-line bg-surface p-2 text-12">
          {diagnostics.map((diagnostic) => (
            <div key={`${diagnostic.code}:${diagnostic.path}`} className="text-fg-muted">
              <span
                className={
                  diagnostic.severity === "error"
                    ? "text-status-danger-fg"
                    : "text-status-warning-fg"
                }
              >
                {diagnostic.severity}
              </span>{" "}
              <span className="text-fg-subtle">{diagnostic.code}</span> {diagnostic.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 内置资源面板：左侧列出技能目录里的 scripts / references / assets 文件，右侧是路径输入框与正文编辑区。
 *
 * 保存与删除都由调用方发请求，面板只负责收集输入；`loading` / `saving` / `deleting` 分别来自查询与
 * 两个 mutation，用来禁用按钮而不是阻塞输入。删除当前打开的文件时由调用方清空右侧内容。
 */
function SkillResourcesPanel({
  resources,
  selectedPath,
  resourcePath,
  resourceContent,
  loading,
  saving,
  deleting,
  onOpen,
  onPathChange,
  onContentChange,
  onSave,
  onDelete,
}: {
  resources: SkillResourceEntry[];
  selectedPath: string | null;
  resourcePath: string;
  resourceContent: string;
  loading: boolean;
  saving: boolean;
  deleting: boolean;
  onOpen: (path: string) => void;
  onPathChange: (path: string) => void;
  onContentChange: (content: string) => void;
  onSave: () => void;
  onDelete: (path: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="grid gap-3 rounded-xl border border-line bg-surface p-3 lg:grid-cols-[minmax(0,260px)_1fr]">
      <div className="space-y-2">
        <div className="flex items-center justify-between text-12">
          <span className="font-medium text-fg-heading">{t.bundledResources}</span>
          {loading && <span className="text-fg-subtle">{t.loading}</span>}
        </div>
        <div className="max-h-52 space-y-1 overflow-auto">
          {resources.map((resource) => (
            <div key={resource.path} className="flex items-center gap-2">
              <button
                type="button"
                className={`min-w-0 flex-1 truncate rounded-lg px-2 py-1 text-left text-12 ${
                  selectedPath === resource.path
                    ? "bg-accent-soft text-accent-fg"
                    : "text-fg-muted hover:bg-hover-on-panel hover:text-fg-heading"
                }`}
                onClick={() => onOpen(resource.path)}
              >
                {resource.path}
              </button>
              <span className="shrink-0 text-11 text-fg-subtle">{resource.size} B</span>
              <button
                type="button"
                className="btn-ghost btn-xs shrink-0"
                disabled={deleting}
                onClick={() => onDelete(resource.path)}
              >
                {t.delete}
              </button>
            </div>
          ))}
          {resources.length === 0 && <p className="text-12 text-fg-subtle">{t.noResourcesYet}</p>}
        </div>
      </div>
      <div className="space-y-2">
        <div className="flex flex-wrap gap-2">
          <input
            className="input min-w-0 flex-1 font-mono text-12"
            value={resourcePath}
            onChange={(e) => onPathChange(e.target.value)}
            placeholder="references/guide.md"
          />
          <button
            type="button"
            className="btn btn-secondary shrink-0"
            disabled={saving}
            onClick={onSave}
          >
            {t.saveResource}
          </button>
        </div>
        <textarea
          className="input h-40 w-full font-mono text-12 leading-relaxed"
          value={resourceContent}
          onChange={(e) => onContentChange(e.target.value)}
          placeholder={t.resourceContent}
        />
      </div>
    </div>
  );
}
