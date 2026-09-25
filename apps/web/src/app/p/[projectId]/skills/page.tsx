"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  skillDescription,
  skillExecutionLabel,
  skillItemTitle,
  skillPackageLabel,
} from "./skillDisplay";
import { isSkillToggleVisible, visibleSkillTreeChildren } from "./skillTree";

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

interface SkillDiagnostic {
  path: string;
  severity: "warning" | "error";
  code: string;
  message: string;
  skillName?: string;
}

interface SkillResourceEntry {
  kind: "scripts" | "references" | "assets";
  path: string;
  size: number;
}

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

/** System-level skill management: view, edit, create, enable/disable. */
export default function SkillsPage() {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null);
  const [raw, setRaw] = useState("");
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState("");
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

  const toggle = useMutation({
    mutationFn: ({ name, enabled }: { name: string; enabled: boolean }) =>
      api(`/api/skills/${name}`, { method: "PATCH", json: { enabled } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["skills"] }),
    onError: (err) => {
      console.error("Failed to toggle skill:", err);
    },
  });

  const save = useMutation({
    mutationFn: () => api(`/api/skills/${editing}`, { method: "PUT", json: { raw } }),
    onSuccess: () => {
      setEditing(null);
      queryClient.invalidateQueries({ queryKey: ["skills"] });
    },
    onError: (err) => {
      console.error("Failed to save skill:", err);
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
    onError: (err) => {
      console.error("Failed to save resource:", err);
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

  async function openEditor(name: string) {
    const data = await api<{ raw: string }>(`/api/skills/${name}`);
    setRaw(data.raw);
    setEditing(name);
    setCreating(false);
    setSelectedResource(null);
    setSelectedFilePath(null);
    setResourcePath("references/notes.md");
    setResourceContent("");
  }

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

  function selectTreeNode(node: SkillTreeNode) {
    if (node.skillName) {
      openEditor(node.skillName);
      return;
    }
    if (node.type === "file") {
      setSelectedFilePath(node.path);
      return;
    }
  }

  async function openResource(path: string) {
    if (!editing) return;
    const data = await api<{ content: string }>(
      `/api/skills/${editing}/resources/${encodeResourcePath(path)}`,
    );
    setSelectedResource(path);
    setResourcePath(path);
    setResourceContent(data.content);
  }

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
    <div className="space-y-4">
      {(toggle.isError ||
        save.isError ||
        saveResource.isError ||
        deleteResource.isError ||
        create.isError) && (
        <p role="alert" className="text-sm text-status-danger-fg">
          {t.operationFailed}
        </p>
      )}
      <div className="flex items-center justify-between gap-3">
        <h1 className="shrink-0 text-20 font-medium text-fg-heading">{t.skills}</h1>
        <div className="flex min-w-0 flex-1 justify-end gap-2">
          <input
            className="input min-w-0 max-w-72 flex-1"
            placeholder={t.searchSkills}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button type="button" className="btn shrink-0 whitespace-nowrap" onClick={openCreate}>
            {t.newSkill}
          </button>
        </div>
      </div>

      {diagnostics.length > 0 && (
        <div className="panel px-4 py-3 text-xs text-fg-muted">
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
            <span className="text-sm font-medium text-fg-heading">{t.newSkill}</span>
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
            className="input h-[50vh] w-full font-mono text-xs leading-relaxed"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
          />
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
        <div className="panel p-2">
          <div className="px-2 pb-2 text-xs font-medium text-fg-muted">{t.skillPackages}</div>
          {visibleTree.length > 0 ? (
            <SkillTree
              nodes={visibleTree}
              selectedSkill={editing}
              selectedFilePath={selectedFilePath}
              skillByName={skillByName}
              expandedNodes={expandedNodes}
              filtering={normalizedFilter.length > 0}
              onSelect={selectTreeNode}
              onToggleExpanded={(nodeId) =>
                setExpandedNodes((current: Set<string>) => {
                  const next = new Set(current);
                  if (next.has(nodeId)) next.delete(nodeId);
                  else next.add(nodeId);
                  return next;
                })
              }
              onToggleEnabled={(name, enabled) => toggle.mutate({ name, enabled })}
              togglePending={toggle.isPending}
            />
          ) : (
            <p className="px-2 py-6 text-sm text-fg-subtle">{t.empty}</p>
          )}
        </div>

        <div className="panel min-w-0 p-3">
          {selectedSkill ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-fg-heading">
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
                  <p className="mt-1 truncate text-xs text-fg-subtle">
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
                <summary className="cursor-pointer text-xs text-fg-muted">
                  {t.uiTechnicalDetails}
                </summary>
                <SkillMetadata skill={selectedSkill} diagnostics={selectedDiagnostics} />
              </details>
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
                onDelete={(path) => deleteResource.mutate(path)}
              />
              <textarea
                className="input h-[50vh] w-full font-mono text-xs leading-relaxed"
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
              />
            </div>
          ) : selectedFilePath ? (
            <div className="space-y-2 text-sm">
              <h2 className="font-medium text-fg-heading">{selectedFilePath}</h2>
              <p className="text-xs text-fg-subtle">{t.skillsFileTreeHint}</p>
            </div>
          ) : (
            <p className="px-2 py-6 text-sm text-fg-subtle">{t.skillsFileTreeSelectPackage}</p>
          )}
        </div>
      </div>
    </div>
  );
}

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
    <div className="space-y-0.5">
      {nodes.map((node) => {
        const skill = node.skillName ? skillByName.get(node.skillName) : undefined;
        const selected =
          (node.skillName && node.skillName === selectedSkill) ||
          (node.type === "file" && node.path === selectedFilePath);
        const hasChildren = node.children.length > 0;
        const expanded = visibleSkillTreeChildren(node.id, expandedNodes, filtering);
        const showToggle =
          !!skill &&
          isSkillToggleVisible({ type: node.type, isOverview: node.type === "overview" });
        return (
          <div key={node.id}>
            <div
              data-skill-tree-row="true"
              className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs ${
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
                  {expanded ? "âŒ„" : "â€º"}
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
                    <span className="truncate">{skillItemTitle(node.skillName, locale)}</span>
                    <span className="shrink-0 text-10 text-fg-subtle font-mono">{node.label}</span>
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

function encodeResourcePath(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function SkillMetadata({
  skill,
  diagnostics,
}: {
  skill: SkillMeta;
  diagnostics: SkillDiagnostic[];
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2 text-xs text-fg-muted">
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
        <div className="space-y-1 rounded-lg border border-line bg-surface p-2 text-xs">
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
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-fg-heading">{t.bundledResources}</span>
          {loading && <span className="text-fg-subtle">{t.loading}</span>}
        </div>
        <div className="max-h-52 space-y-1 overflow-auto">
          {resources.map((resource) => (
            <div key={resource.path} className="flex items-center gap-2">
              <button
                type="button"
                className={`min-w-0 flex-1 truncate rounded-lg px-2 py-1 text-left text-xs ${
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
          {resources.length === 0 && <p className="text-xs text-fg-subtle">{t.noResourcesYet}</p>}
        </div>
      </div>
      <div className="space-y-2">
        <div className="flex flex-wrap gap-2">
          <input
            className="input min-w-0 flex-1 font-mono text-xs"
            value={resourcePath}
            onChange={(e) => onPathChange(e.target.value)}
            placeholder="references/guide.md"
          />
          <button type="button" className="btn shrink-0" disabled={saving} onClick={onSave}>
            {t.saveResource}
          </button>
        </div>
        <textarea
          className="input h-40 w-full font-mono text-xs leading-relaxed"
          value={resourceContent}
          onChange={(e) => onContentChange(e.target.value)}
          placeholder={t.resourceContent}
        />
      </div>
    </div>
  );
}
