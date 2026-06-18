"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { skillDescription, skillExecutionLabel } from "./skillDisplay";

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
  const visibleTree = filterSkillTree(skills.data?.tree ?? [], normalizedFilter, skillByName);
  const selectedSkill = editing ? skillByName.get(editing) : undefined;
  const selectedDiagnostics = selectedSkill
    ? (diagnosticsBySkill.get(selectedSkill.name) ?? [])
    : [];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="shrink-0 text-lg font-semibold text-white">{t.skills}</h1>
        <div className="flex min-w-0 flex-1 justify-end gap-2">
          <input
            className="input min-w-0 max-w-72 flex-1"
            placeholder="Search skills"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button type="button" className="btn shrink-0 whitespace-nowrap" onClick={openCreate}>
            {t.newSkill}
          </button>
        </div>
      </div>

      {diagnostics.length > 0 && (
        <div className="panel px-4 py-3 text-xs text-zinc-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-white">Skill diagnostics</span>
            <span className="chip bg-amber-950/50 text-amber-300">
              {diagnostics.filter((diagnostic) => diagnostic.severity === "warning").length}{" "}
              warnings
            </span>
            <span className="chip bg-red-950/50 text-red-300">
              {diagnostics.filter((diagnostic) => diagnostic.severity === "error").length} errors
            </span>
          </div>
        </div>
      )}

      {creating && (
        <div className="panel space-y-2 p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-white">{t.newSkill}</span>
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
          <div className="px-2 pb-2 text-xs font-medium text-zinc-400">Skill packages</div>
          {visibleTree.length > 0 ? (
            <SkillTree
              nodes={visibleTree}
              selectedSkill={editing}
              selectedFilePath={selectedFilePath}
              skillByName={skillByName}
              onSelect={selectTreeNode}
            />
          ) : (
            <p className="px-2 py-6 text-sm text-zinc-500">{t.empty}</p>
          )}
        </div>

        <div className="panel min-w-0 p-3">
          {selectedSkill ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-white">
                      {selectedSkill.name}
                    </span>
                    <span className="chip bg-zinc-800 text-zinc-400">
                      {selectedSkill.isOverview
                        ? "overview"
                        : skillExecutionLabel(selectedSkill.execution, locale)}
                    </span>
                    <span className="chip bg-zinc-800 text-zinc-400">
                      {selectedSkill.builtin ? t.builtin : t.custom}
                    </span>
                  </div>
                  <p className="mt-1 truncate text-xs text-zinc-500">
                    {skillDescription(selectedSkill.name, locale, selectedSkill.description)}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {!selectedSkill.isOverview && (
                    <label className="flex items-center gap-1.5 text-xs text-zinc-400">
                      <input
                        type="checkbox"
                        checked={selectedSkill.enabled}
                        onChange={(e) =>
                          toggle.mutate({ name: selectedSkill.name, enabled: e.target.checked })
                        }
                      />
                      {t.enabled}
                    </label>
                  )}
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
              <SkillMetadata skill={selectedSkill} diagnostics={selectedDiagnostics} />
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
              <h2 className="font-medium text-white">{selectedFilePath}</h2>
              <p className="text-xs text-zinc-500">
                This file is part of the skill package tree. Select a SKILL.md node to edit skill
                instructions and managed resources.
              </p>
            </div>
          ) : (
            <p className="px-2 py-6 text-sm text-zinc-500">
              Select a skill package or child skill.
            </p>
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
): SkillTreeNode[] {
  if (!filter) return nodes;
  const out: SkillTreeNode[] = [];
  for (const node of nodes) {
    const skill = node.skillName ? skillByName.get(node.skillName) : undefined;
    const children = filterSkillTree(node.children, filter, skillByName);
    const text = [node.label, node.path, skill?.searchText, node.description]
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
  onSelect,
  depth = 0,
}: {
  nodes: SkillTreeNode[];
  selectedSkill: string | null;
  selectedFilePath: string | null;
  skillByName: Map<string, SkillMeta>;
  onSelect: (node: SkillTreeNode) => void;
  depth?: number;
}) {
  return (
    <div className="space-y-0.5">
      {nodes.map((node) => {
        const skill = node.skillName ? skillByName.get(node.skillName) : undefined;
        const selected =
          (node.skillName && node.skillName === selectedSkill) ||
          (node.type === "file" && node.path === selectedFilePath);
        return (
          <div key={node.id}>
            <button
              type="button"
              className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${
                selected
                  ? "bg-accent/20 text-accent"
                  : "text-zinc-400 hover:bg-zinc-900 hover:text-white"
              }`}
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => onSelect(node)}
            >
              <span className="w-3 shrink-0 text-zinc-600">{treeSymbol(node.type)}</span>
              <span className="min-w-0 flex-1 truncate">{node.label}</span>
              {node.type === "skill" && skill && !skill.enabled && (
                <span className="shrink-0 text-[10px] text-zinc-600">off</span>
              )}
            </button>
            {node.children.length > 0 && (
              <SkillTree
                nodes={node.children}
                selectedSkill={selectedSkill}
                selectedFilePath={selectedFilePath}
                skillByName={skillByName}
                onSelect={onSelect}
                depth={depth + 1}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function treeSymbol(type: SkillTreeNode["type"]): string {
  if (type === "overview") return "#";
  if (type === "skill") return "*";
  if (type === "file") return "-";
  return "/";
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
      <div className="flex flex-wrap gap-2 text-xs text-zinc-400">
        {skill.disableModelInvocation && (
          <span className="chip bg-zinc-800 text-zinc-400">model invocation disabled</span>
        )}
        {skill.userInvocable === false && (
          <span className="chip bg-zinc-800 text-zinc-400">not user invocable</span>
        )}
        {skill.model && <span className="chip bg-zinc-800 text-zinc-400">model {skill.model}</span>}
        {skill.effort && (
          <span className="chip bg-zinc-800 text-zinc-400">effort {skill.effort}</span>
        )}
        {skill.shell && <span className="chip bg-zinc-800 text-zinc-400">shell {skill.shell}</span>}
        {skill.paths?.map((path) => (
          <span key={path} className="chip bg-zinc-800 text-zinc-400">
            {path}
          </span>
        ))}
      </div>
      {diagnostics.length > 0 && (
        <div className="space-y-1 rounded border border-edge bg-zinc-950/50 p-2 text-xs">
          {diagnostics.map((diagnostic) => (
            <div key={`${diagnostic.code}:${diagnostic.path}`} className="text-zinc-300">
              <span className={diagnostic.severity === "error" ? "text-red-300" : "text-amber-300"}>
                {diagnostic.severity}
              </span>{" "}
              <span className="text-zinc-500">{diagnostic.code}</span> {diagnostic.message}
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
  return (
    <div className="grid gap-3 rounded border border-edge bg-zinc-950/40 p-3 lg:grid-cols-[minmax(0,260px)_1fr]">
      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-white">Bundled resources</span>
          {loading && <span className="text-zinc-500">loading</span>}
        </div>
        <div className="max-h-52 space-y-1 overflow-auto">
          {resources.map((resource) => (
            <div key={resource.path} className="flex items-center gap-2">
              <button
                type="button"
                className={`min-w-0 flex-1 truncate rounded px-2 py-1 text-left text-xs ${
                  selectedPath === resource.path
                    ? "bg-accent/20 text-accent"
                    : "text-zinc-400 hover:bg-zinc-900 hover:text-white"
                }`}
                onClick={() => onOpen(resource.path)}
              >
                {resource.path}
              </button>
              <span className="shrink-0 text-[11px] text-zinc-600">{resource.size} B</span>
              <button
                type="button"
                className="btn-ghost shrink-0 px-2 py-1 text-[11px]"
                disabled={deleting}
                onClick={() => onDelete(resource.path)}
              >
                delete
              </button>
            </div>
          ))}
          {resources.length === 0 && <p className="text-xs text-zinc-500">No resources yet.</p>}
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
            Save resource
          </button>
        </div>
        <textarea
          className="input h-40 w-full font-mono text-xs leading-relaxed"
          value={resourceContent}
          onChange={(e) => onContentChange(e.target.value)}
          placeholder="Resource content"
        />
      </div>
    </div>
  );
}
