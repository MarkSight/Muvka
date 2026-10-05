"use client";

/**
 * 设置 → 场景页签的 owner：配置场景组成（菜单/阶段、停靠面板、注入技能、入口页、agent 角色提示词），
 * 并决定它是否发布到项目创建入口。
 *
 * 数据来源：场景列表与技能列表两个查询（query key 为 `scenarios`、`skills`）；保存、删除、发布切换后
 * 只失效场景列表。
 * 内置场景以覆盖行形式编辑（`builtin && overridden`），重置 = 删除覆盖行、回到代码里的默认值。
 * 不变量：工作流五段文本（对象关系、阶段节点、阶段边、能力绑定、评审门）在保存前必须经
 * `parseWorkflowText` 解析、再经 `validateWorkflowDraft` 校验，否则 `onSave` 不得被调起；
 * 被 `apps/web/src/components/settings/ScenariosSection.test.ts` 按源码文本扫描，新建/编辑/发布
 * 三条路径必须继续带上 `objectGraph`、`stageGraph`、`capabilityBindings`、`reviewGates` 四个字段，
 * 并保留 `const { builtin, overridden, available, entryStage, id, ...config }` 这行解构。
 * 边界：技能是否存在、provider 能力等只有服务端能判的事不在这里预检，失败按路由返回的错误显示。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { api } from "@/lib/api";
import { invalidateQuery } from "@/lib/client/queryInvalidation";
import { taskSubmissionErrorMessage } from "@/lib/client/taskSubmission";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { STAGE_CAPABILITIES } from "@/lib/scenarios/catalog";
import {
  type ScenarioSummaryDto,
  scenarioDisplayDescription,
  scenarioDisplayName,
  summaryDisplay,
} from "@/lib/scenarios/display";
import { STAGE_ICONS, stageIcon } from "@/lib/scenarios/icons";
import type { ScenarioConfigUpdate, ScenarioStageConfig } from "@markartland/shared/scenario";
import {
  CREATIVE_OBJECT_ACTIONS,
  CREATIVE_OBJECT_CAPABILITIES,
  CREATIVE_OBJECT_RELATIONS,
  type ScenarioCapabilityBinding,
  type ScenarioObjectGraph,
  type ScenarioObjectRelation,
  type ScenarioReviewGate,
  type ScenarioStageEdge,
  type ScenarioStageGraph,
  WORKFLOW_NODE_TYPES,
  findBrokenCapabilityBindings,
  findBrokenNodeReviewGateReferences,
  findBrokenObjectRelations,
  findBrokenReviewGateReferences,
  findBrokenStageEdges,
  findBrokenStageObjectReferences,
  findUnknownObjectIds,
} from "@markartland/shared/workflowObject";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";

type WorkflowDraftFields = Pick<
  ScenarioConfigUpdate,
  "objectGraph" | "stageGraph" | "capabilityBindings" | "reviewGates"
>;

/**
 * 设置 → 场景：场景组合的管理界面。
 *
 * `editing` 为 null 时渲染列表；非 null 时整页换成 `ScenarioEditor`，此时 `editing.id` 为 null 表示
 * 新建（POST），否则是编辑覆盖行（PUT）。列表与编辑器不同时出现，所以编辑器可以放心用挂载时的初值。
 */
export function ScenariosSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [editing, setEditing] = useState<{ id: string | null; draft: ScenarioConfigUpdate } | null>(
    null,
  );
  const [saveError, setSaveError] = useState<string | null>(null);

  const scenarios = useQuery({
    queryKey: ["scenarios"],
    queryFn: () => api<{ scenarios: ScenarioSummaryDto[] }>("/api/scenarios"),
  });
  const skills = useQuery({
    queryKey: ["skills"],
    queryFn: () => api<{ skills: { name: string; enabled?: boolean }[] }>("/api/skills"),
  });

  // invalidateQuery 返回的就是失效动作本身（为 onSuccess 设计），这里直接拿来用。
  const refresh = invalidateQuery(queryClient, ["scenarios"]);

  const save = useMutation({
    mutationFn: ({ id, draft }: { id: string | null; draft: ScenarioConfigUpdate }) =>
      id
        ? api(`/api/scenarios/${id}`, { method: "PUT", json: draft })
        : api("/api/scenarios", { method: "POST", json: draft }),
    onSuccess: () => {
      refresh();
      setEditing(null);
      setSaveError(null);
    },
    onError: (error: Error) => setSaveError(error.message),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/scenarios/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      setEditing(null);
      setSaveError(null);
    },
    // 删除失败不再静默：与保存共用同一条行内错误条（编辑器里带「保存失败」前缀，列表里直接显示）。
    onError: (error: Error) => setSaveError(taskSubmissionErrorMessage(error, t)),
  });

  // 发布开关只改 `published`：`builtin`、`overridden`、`available`、`entryStage` 是列表派生出来的
  // 展示字段（服务端也认不出来），先摘掉再展开，body 才是纯配置。
  const publishToggle = useMutation({
    mutationFn: (scenario: ScenarioSummaryDto) => {
      const { builtin, overridden, available, entryStage, id, ...config } = scenario;
      return api(`/api/scenarios/${id}`, {
        method: "PUT",
        json: { ...config, published: !scenario.published },
      });
    },
    onSuccess: refresh,
    // 开关打在列表行上，失败曾经什么都不显示——同样走这条行内错误条。
    onError: (error: Error) => setSaveError(taskSubmissionErrorMessage(error, t)),
  });

  if (editing) {
    return (
      <div className="space-y-3">
        {dialog}
        <ScenarioEditor
          draft={editing.draft}
          skills={(skills.data?.skills ?? []).filter((s) => s.enabled !== false)}
          saving={save.isPending}
          error={saveError ? `${t.scenarioSaveFailed}: ${saveError}` : null}
          onCancel={() => {
            setEditing(null);
            setSaveError(null);
          }}
          onSave={(draft) => save.mutate({ id: editing.id, draft })}
        />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {dialog}
      <div className="flex items-center justify-between">
        <h3 className="text-14 font-medium text-fg-heading">{t.scenariosSection}</h3>
        <button
          type="button"
          className="btn btn-secondary flex items-center gap-1"
          onClick={() =>
            setEditing({
              id: null,
              draft: {
                name: "",
                description: "",
                icon: "boxes",
                published: false,
                entryStageId: null,
                stages: [],
                skills: [],
                rolePrompt: null,
                objectGraph: { objects: [], relations: [] },
                stageGraph: { nodes: [], edges: [] },
                capabilityBindings: [],
                reviewGates: [],
                customObjects: [],
                extends: null,
                parameters: [],
                requiredProviders: [],
              },
            })
          }
        >
          <Plus size={14} />
          {t.scenarioNew}
        </button>
      </div>

      {/* 列表态的行内错误条：删除 / 发布切换失败都落在这里（编辑态则经 ScenarioEditor 显示）。 */}
      {saveError && <p className="text-12 text-status-danger-fg">{saveError}</p>}

      <div className="space-y-2">
        {(scenarios.data?.scenarios ?? []).map((scenario) => {
          const Icon = stageIcon(scenario.icon);
          const display = summaryDisplay(scenario);
          return (
            <div key={scenario.id} className="panel flex items-center gap-3 p-3">
              <Icon size={18} className="shrink-0 text-fg-muted" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-13 font-medium text-fg-heading">
                    {scenarioDisplayName(display, t as Record<string, string>)}
                  </span>
                  {scenario.builtin && (
                    <span className="rounded-full bg-chip px-1.5 py-0.5 text-10 text-fg-muted">
                      {t.scenarioBuiltin}
                    </span>
                  )}
                  {scenario.overridden && (
                    <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-10 text-accent-fg">
                      {t.scenarioOverridden}
                    </span>
                  )}
                </div>
                <p className="truncate text-12 text-fg-subtle">
                  {scenarioDisplayDescription(display, t as Record<string, string>) || "—"}
                  {" · "}
                  {scenario.stages.length > 0
                    ? scenario.stages
                        .map((stage) => stageLabel(stage.id, t as Record<string, string>))
                        .join(" / ")
                    : t.comingSoon}
                </p>
              </div>
              <label className="flex shrink-0 items-center gap-1.5 text-12 text-fg-muted">
                <input
                  type="checkbox"
                  checked={scenario.published}
                  disabled={publishToggle.isPending}
                  onChange={() => publishToggle.mutate(scenario)}
                />
                {t.scenarioPublishToggle}
              </label>
              <button
                type="button"
                className="btn-ghost p-1.5"
                title={t.edit}
                aria-label={t.edit}
                onClick={() =>
                  setEditing({
                    id: scenario.id,
                    draft: {
                      name: scenario.name,
                      description: scenario.description,
                      icon: scenario.icon,
                      published: scenario.published,
                      entryStageId: scenario.entryStageId,
                      stages: scenario.stages,
                      skills: scenario.skills,
                      rolePrompt: scenario.rolePrompt,
                      objectGraph: scenario.objectGraph,
                      stageGraph: scenario.stageGraph,
                      capabilityBindings: scenario.capabilityBindings,
                      reviewGates: scenario.reviewGates,
                      customObjects: scenario.customObjects,
                      extends: scenario.extends,
                      parameters: scenario.parameters,
                      requiredProviders: scenario.requiredProviders,
                    },
                  })
                }
              >
                <Pencil size={14} />
              </button>
              {scenario.builtin ? (
                scenario.overridden && (
                  <button
                    type="button"
                    className="btn-ghost p-1.5"
                    title={t.scenarioReset}
                    aria-label={t.scenarioReset}
                    onClick={async () => {
                      if (await confirm(t.scenarioResetConfirm)) remove.mutate(scenario.id);
                    }}
                  >
                    <RotateCcw size={14} />
                  </button>
                )
              ) : (
                <button
                  type="button"
                  className="btn-ghost btn-xs text-status-danger-fg"
                  title={t.delete}
                  aria-label={t.delete}
                  onClick={async () => {
                    if (await confirm(t.scenarioDeleteConfirm)) remove.mutate(scenario.id);
                  }}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 阶段 id 转展示文案：先按 `STAGE_CAPABILITIES` 的字典键查，查不到（自定义阶段）就原样显示 id。 */
function stageLabel(stageId: string, t: Record<string, string>): string {
  const capability = STAGE_CAPABILITIES.find((stage) => stage.id === stageId);
  return (capability && t[capability.labelKey]) || stageId;
}

/**
 * 场景编辑器：整页表单一，草稿只在本地，点「保存」才交给 `onSave`。
 *
 * `draft` 只在挂载时取一次初值，切换被编辑的场景要靠重新挂载（列表与编辑器互斥，天然满足）。
 * `skills` 只传已启用的技能；技能列表为空 = 全部技能（`scopedSkillSource` 对空列表放行整个技能源），
 * 所以「全部技能」勾选框只做清空，不能取消勾选。
 * `entryStageId` 为 null 表示「第一个阶段」（服务端与 `projectEntryHref` 同口径），因此空选项显示的
 * 是 `stages[0]` 的名字，而不是「无入口」。
 * 保存前 `buildDraft` 先解析五段文本再校验跨引用，任一步失败只显示错误、不调 `onSave`。
 */
function ScenarioEditor({
  draft: initial,
  skills,
  saving,
  error,
  onSave,
  onCancel,
}: {
  draft: ScenarioConfigUpdate;
  skills: { name: string }[];
  saving: boolean;
  error: string | null;
  onSave: (draft: ScenarioConfigUpdate) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const tr = t as Record<string, string | undefined>;
  const [draft, setDraft] = useState(initial);
  const [relationsText, setRelationsText] = useState(serializeRelations(initial.objectGraph));
  const [nodesText, setNodesText] = useState(serializeNodes(initial.stageGraph));
  const [edgesText, setEdgesText] = useState(serializeEdges(initial.stageGraph));
  const [bindingsText, setBindingsText] = useState(serializeBindings(initial.capabilityBindings));
  const [reviewGatesText, setReviewGatesText] = useState(serializeReviewGates(initial.reviewGates));
  const [localError, setLocalError] = useState<string | null>(null);
  const allSkills = draft.skills.length === 0;

  const includedIds = new Set(draft.stages.map((stage) => stage.id));

  function toggleStage(stageId: string) {
    setDraft((d) => {
      const included = d.stages.some((stage) => stage.id === stageId);
      const capability = STAGE_CAPABILITIES.find((stage) => stage.id === stageId);
      const stages = included
        ? d.stages.filter((stage) => stage.id !== stageId)
        : [...d.stages, { id: stageId, panel: capability?.defaultPanel ?? false }];
      const entryStageId =
        d.entryStageId && stages.some((stage) => stage.id === d.entryStageId)
          ? d.entryStageId
          : null;
      return { ...d, stages, entryStageId };
    });
  }

  function moveStage(index: number, delta: -1 | 1) {
    setDraft((d) => {
      const stages = [...d.stages];
      const target = index + delta;
      if (target < 0 || target >= stages.length) return d;
      const [item] = stages.splice(index, 1);
      stages.splice(target, 0, item as ScenarioStageConfig);
      return { ...d, stages };
    });
  }

  function setPanel(stageId: string, panel: boolean) {
    setDraft((d) => ({
      ...d,
      stages: d.stages.map((stage) => (stage.id === stageId ? { ...stage, panel } : stage)),
    }));
  }

  function toggleObject(objectId: string) {
    setDraft((d) => {
      const objects = d.objectGraph.objects.includes(objectId)
        ? d.objectGraph.objects.filter((id) => id !== objectId)
        : [...d.objectGraph.objects, objectId];
      return { ...d, objectGraph: { ...d.objectGraph, objects } };
    });
  }

  function buildDraft(): ScenarioConfigUpdate | null {
    const parsed = parseWorkflowText({
      objectGraph: draft.objectGraph,
      relationsText,
      nodesText,
      edgesText,
      bindingsText,
      reviewGatesText,
    });
    if ("error" in parsed) {
      setLocalError(parsed.error);
      return null;
    }
    const nextDraft = { ...draft, ...parsed.value };
    const validationError = validateWorkflowDraft(nextDraft, t);
    if (validationError) {
      setLocalError(validationError);
      return null;
    }
    setLocalError(null);
    return nextDraft;
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <label className="block space-y-1">
          <span className="text-12 text-fg-muted">{t.scenarioName}</span>
          <input
            className="input"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-12 text-fg-muted">{t.scenarioIcon}</span>
          <select
            className="input"
            value={draft.icon}
            onChange={(e) => setDraft({ ...draft, icon: e.target.value })}
          >
            {Object.keys(STAGE_ICONS).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="block space-y-1">
        <span className="text-12 text-fg-muted">{t.scenarioDescriptionLabel}</span>
        <input
          className="input"
          value={draft.description}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
        />
      </label>

      <div className="space-y-1">
        <span className="text-12 text-fg-muted">{t.scenarioStagesLabel}</span>
        <div className="space-y-1">
          {draft.stages.map((stage, index) => (
            <div
              key={stage.id}
              className="flex items-center gap-2 rounded-xl border border-line px-2 py-1.5"
            >
              <input type="checkbox" checked onChange={() => toggleStage(stage.id)} />
              <span className="flex-1 text-13 text-fg">
                {stageLabel(stage.id, t as Record<string, string>)}
              </span>
              <label className="flex items-center gap-1 text-11 text-fg-subtle">
                <input
                  type="checkbox"
                  checked={stage.panel}
                  onChange={(e) => setPanel(stage.id, e.target.checked)}
                />
                {t.scenarioPanelFlag}
              </label>
              <button
                type="button"
                className="btn-ghost p-1"
                aria-label="up"
                disabled={index === 0}
                onClick={() => moveStage(index, -1)}
              >
                <ChevronUp size={12} />
              </button>
              <button
                type="button"
                className="btn-ghost p-1"
                aria-label="down"
                disabled={index === draft.stages.length - 1}
                onClick={() => moveStage(index, 1)}
              >
                <ChevronDown size={12} />
              </button>
            </div>
          ))}
          <div className="flex flex-wrap gap-2 pt-1">
            {STAGE_CAPABILITIES.filter((capability) => !includedIds.has(capability.id)).map(
              (capability) => (
                <button
                  type="button"
                  key={capability.id}
                  className="btn-ghost flex items-center gap-1 text-12"
                  onClick={() => toggleStage(capability.id)}
                >
                  <Plus size={12} />
                  {stageLabel(capability.id, t as Record<string, string>)}
                </button>
              ),
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <label className="block space-y-1">
          <span className="text-12 text-fg-muted">{t.scenarioEntryStage}</span>
          <select
            className="input"
            value={draft.entryStageId ?? ""}
            onChange={(e) => setDraft({ ...draft, entryStageId: e.target.value || null })}
          >
            <option value="">
              {draft.stages[0] ? stageLabel(draft.stages[0].id, t as Record<string, string>) : "—"}
            </option>
            {draft.stages.map((stage) => (
              <option key={stage.id} value={stage.id}>
                {stageLabel(stage.id, t as Record<string, string>)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-end gap-2 pb-2 text-13 text-fg-muted">
          <input
            type="checkbox"
            checked={draft.published}
            onChange={(e) => setDraft({ ...draft, published: e.target.checked })}
          />
          {t.scenarioPublishToggle}
        </label>
      </div>

      <div className="space-y-1">
        <span className="text-12 text-fg-muted">{t.scenarioSkills}</span>
        <label className="flex items-center gap-2 text-13 text-fg-muted">
          <input
            type="checkbox"
            checked={allSkills}
            onChange={() => setDraft({ ...draft, skills: [] })}
            disabled={allSkills}
          />
          {t.scenarioSkillsAll}
        </label>
        <div className="grid max-h-40 grid-cols-2 gap-x-3 gap-y-1 overflow-y-auto">
          {skills.map((skill) => {
            const checked = draft.skills.includes(skill.name);
            return (
              <label key={skill.name} className="flex items-center gap-2 text-12 text-fg-muted">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      skills: e.target.checked
                        ? [...draft.skills, skill.name]
                        : draft.skills.filter((name) => name !== skill.name),
                    })
                  }
                />
                <span className="truncate">{skill.name}</span>
              </label>
            );
          })}
        </div>
      </div>

      <label className="block space-y-1">
        <span className="text-12 text-fg-muted">{t.scenarioRolePrompt}</span>
        <textarea
          className="input min-h-24 resize-y"
          value={draft.rolePrompt ?? ""}
          onChange={(e) => setDraft({ ...draft, rolePrompt: e.target.value || null })}
        />
      </label>

      <div className="space-y-3 rounded-xl border border-line p-3">
        <div className="flex items-center justify-between">
          <span className="text-12 font-medium text-fg-muted">
            {tr.scenarioWorkflowObjects ?? t.scenarioWorkflowObjects}
          </span>
          <span className="text-11 text-fg-subtle">
            {draft.objectGraph.objects.length} / {CREATIVE_OBJECT_CAPABILITIES.length}
          </span>
        </div>
        <div className="grid max-h-48 grid-cols-2 gap-2 overflow-y-auto md:grid-cols-3">
          {CREATIVE_OBJECT_CAPABILITIES.map((object) => {
            const checked = draft.objectGraph.objects.includes(object.id);
            return (
              <label
                key={object.id}
                className="flex min-w-0 items-start gap-2 rounded-lg border border-line px-2 py-1.5 text-12 text-fg-muted"
              >
                <input type="checkbox" checked={checked} onChange={() => toggleObject(object.id)} />
                <span className="min-w-0">
                  <span className="block truncate text-fg">{object.label}</span>
                  <span className="block truncate text-10 text-fg-subtle">
                    {object.id} · {object.defaultStageId ?? "stage"}
                  </span>
                </span>
              </label>
            );
          })}
        </div>

        <WorkflowTextArea
          label={tr.scenarioObjectRelations ?? t.scenarioObjectRelations}
          value={relationsText}
          onChange={setRelationsText}
          placeholder="project | lesson | owns"
        />
        <WorkflowTextArea
          label={tr.scenarioStageNodes ?? t.scenarioStageNodes}
          value={nodesText}
          onChange={setNodesText}
          placeholder="lesson_video | generate | Lesson video | lesson,slide | video_track | generate_media |"
          rows={5}
        />
        <WorkflowTextArea
          label={tr.scenarioStageEdges ?? t.scenarioStageEdges}
          value={edgesText}
          onChange={setEdgesText}
          placeholder="lesson_script | lesson_video"
        />
        <WorkflowTextArea
          label={tr.scenarioCapabilityBindings ?? t.scenarioCapabilityBindings}
          value={bindingsText}
          onChange={setBindingsText}
          placeholder="lesson_video | general_technique | video_generation | video"
        />
        <WorkflowTextArea
          label={tr.scenarioReviewGates ?? t.scenarioReviewGates}
          value={reviewGatesText}
          onChange={setReviewGatesText}
          placeholder="lesson_review | Lesson review | lesson,slide,video_track | delivery_asset"
        />
      </div>

      {(localError || error) && (
        <p className="text-12 text-status-danger-fg">{localError ?? error}</p>
      )}

      <div className="flex gap-2">
        <button
          type="button"
          className="btn"
          disabled={!draft.name.trim() || saving}
          onClick={() => {
            const nextDraft = buildDraft();
            if (nextDraft) onSave(nextDraft);
          }}
        >
          {t.save}
        </button>
        <button type="button" className="btn-ghost" onClick={onCancel}>
          {t.cancel}
        </button>
      </div>
    </div>
  );
}

/** 工作流文本区：受控的多行文本框，只透传文本，解析与校验由 `parseWorkflowText` 负责。 */
function WorkflowTextArea({
  label,
  value,
  onChange,
  placeholder,
  rows = 3,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  rows?: number;
}) {
  return (
    <label className="block space-y-1">
      <span className="text-12 text-fg-muted">{label}</span>
      <textarea
        className="input resize-y font-mono text-12"
        rows={rows}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

/** 对象关系序列化：每行 `from | to | type`，列顺序必须与 `parseWorkflowText` 的解析顺序一致。 */
function serializeRelations(graph: ScenarioObjectGraph): string {
  return graph.relations
    .map((relation) => joinParts(relation.from, relation.to, relation.type))
    .join("\n");
}

/**
 * 阶段节点序列化：每行 `id | type | label | 输入对象 | 输出对象 | 动作 | 评审门`（逗号分隔列表，
 * 末列可为空）。`parallel` 与 `when` 不在这套文本格式里，解析时固定回 false/null。
 */
function serializeNodes(graph: ScenarioStageGraph): string {
  return graph.nodes
    .map((node) =>
      joinParts(
        node.id,
        node.type,
        node.label,
        node.inputObjects.join(","),
        node.outputObjects.join(","),
        node.actions.join(","),
        node.reviewGateId ?? "",
      ),
    )
    .join("\n");
}

/** 阶段边序列化：每行 `from | to`；`condition` 不在文本格式里，解析时固定回 null。 */
function serializeEdges(graph: ScenarioStageGraph): string {
  return graph.edges.map((edge) => joinParts(edge.from, edge.to)).join("\n");
}

/** 能力绑定序列化：每行 `节点 id | 技能槽 | 任务类型 | provider 类别`（后三列逗号分隔）。 */
function serializeBindings(bindings: ScenarioCapabilityBinding[]): string {
  return bindings
    .map((binding) =>
      joinParts(
        binding.nodeId,
        binding.skillSlots.join(","),
        binding.taskTypes.join(","),
        binding.providerKinds.join(","),
      ),
    )
    .join("\n");
}

/**
 * 评审门序列化：每行 `id | 名称 | 对象列表 | 必须先于的阶段列表`。
 * `approvers`、`timeoutHours`、`autoApproveOnTimeout`、`conditions` 不在文本格式里，解析时回固定默认值。
 */
function serializeReviewGates(gates: ScenarioReviewGate[]): string {
  return gates
    .map((gate) =>
      joinParts(gate.id, gate.label, gate.objectIds.join(","), gate.requiredBefore.join(",")),
    )
    .join("\n");
}

/** 文本格式的列分隔符；列的含义由调用它的各个 `serialize*` 决定。 */
function joinParts(...parts: string[]): string {
  return parts.join(" | ");
}

/**
 * 把五段文本解析成工作流字段；对象的勾选来自入参，不在文本里。
 *
 * 每行的列数下限与枚举取值在各自的 `parse` 回调里判；只要有一行不合法就整体返回 `{error}`，
 * 界面直接显示这条错误。`parallel`、`when`、`condition`、评审门审批人等文本格式未覆盖的字段一律
 * 回落到固定默认值——保存按这份结果整段覆盖，界面里没有它们的编辑入口。
 */
function parseWorkflowText(input: {
  objectGraph: ScenarioObjectGraph;
  relationsText: string;
  nodesText: string;
  edgesText: string;
  bindingsText: string;
  reviewGatesText: string;
}): { value: WorkflowDraftFields } | { error: string } {
  const relations = parseLines(input.relationsText, 3, "relations", (parts) => {
    const [from, to, relationType] = parts as [string, string, string, ...string[]];
    if (!isRelation(relationType)) return null;
    return { from, to, type: relationType };
  });
  if ("error" in relations) return relations;

  const nodes = parseLines(input.nodesText, 7, "nodes", (parts) => {
    const [id, nodeType, label, inputObjects, outputObjects, rawActions, reviewGateId] = parts as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      ...string[],
    ];
    if (!isNodeType(nodeType)) return null;
    const actions = splitList(rawActions);
    if (!actions.every(isAction)) return null;
    const nodeActions = actions as ScenarioStageGraph["nodes"][number]["actions"];
    return {
      id,
      type: nodeType,
      label,
      inputObjects: splitList(inputObjects),
      outputObjects: splitList(outputObjects),
      actions: nodeActions,
      reviewGateId: reviewGateId || null,
      parallel: false,
      when: null,
    };
  });
  if ("error" in nodes) return nodes;

  const edges = parseLines(input.edgesText, 2, "edges", (parts) => {
    const [from, to] = parts as [string, string, ...string[]];
    return { from, to, condition: null };
  });
  if ("error" in edges) return edges;

  const capabilityBindings = parseLines(input.bindingsText, 4, "bindings", (parts) => {
    const [nodeId, skillSlots, taskTypes, rawProviderKinds] = parts as [
      string,
      string,
      string,
      string,
      ...string[],
    ];
    const providerKinds = splitList(rawProviderKinds);
    if (!providerKinds.every(isProviderKind)) return null;
    const bindingProviderKinds = providerKinds as ScenarioCapabilityBinding["providerKinds"];
    return {
      nodeId,
      skillSlots: splitList(skillSlots),
      taskTypes: splitList(taskTypes),
      providerKinds: bindingProviderKinds,
    };
  });
  if ("error" in capabilityBindings) return capabilityBindings;

  const reviewGates = parseLines(input.reviewGatesText, 4, "review gates", (parts) => {
    const [id, label, objectIds, requiredBefore] = parts as [
      string,
      string,
      string,
      string,
      ...string[],
    ];
    return {
      id,
      label,
      objectIds: splitList(objectIds),
      requiredBefore: splitList(requiredBefore),
      approvers: [],
      timeoutHours: null,
      autoApproveOnTimeout: false,
      conditions: [],
    };
  });
  if ("error" in reviewGates) return reviewGates;

  return {
    value: {
      objectGraph: { objects: input.objectGraph.objects, relations: relations.value },
      stageGraph: { nodes: nodes.value, edges: edges.value },
      capabilityBindings: capabilityBindings.value,
      reviewGates: reviewGates.value,
    },
  };
}

/**
 * 逐行解析的公共骨架：跳过空行与 `#` 开头的行，按 `|` 切列并 trim。
 *
 * 前 `minParts` 列必须都存在且非空，多出的列交给 `parse`（例如列尾允许留空的评审门 id）。
 * 任一行不合法就整体失败：保存是原子的，不做部分解析。
 * 错误文本里的行号是跳过空行与 `#` 行之后的序号，与编辑器里看到的行号不一定一致。
 */
function parseLines<T>(
  text: string,
  minParts: number,
  label: string,
  parse: (parts: string[]) => T | null,
): { value: T[] } | { error: string } {
  const value: T[] = [];
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  for (const [index, line] of lines.entries()) {
    const parts = line.split("|").map((part) => part.trim());
    if (parts.length < minParts || parts.some((part, partIndex) => partIndex < minParts && !part)) {
      return { error: `${label} line ${index + 1} is invalid` };
    }
    const parsed = parse(parts);
    if (!parsed) return { error: `${label} line ${index + 1} is invalid` };
    value.push(parsed);
  }
  return { value };
}

/** 逗号分隔的内联列表（如 `lesson,slide`）切分：去空白、丢空项，空串得到空数组。 */
function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 保存前的引用校验：对象 id、关系两端、节点引用的对象与边、能力绑定的节点、评审门的对象与节点引用。
 *
 * 返回第一条命中的字典文案，`null` 表示通过。这里只是省一次往返的预检，权威在服务端
 * `saveScenarioConfig`（它还查 stage id 合法性与重复、入口 stage、绑定的任务类型）。
 */
function validateWorkflowDraft(draft: ScenarioConfigUpdate, t: Dict): string | null {
  if (findUnknownObjectIds(draft.objectGraph).length > 0) return t.scenarioErrUnknownObject;
  if (findBrokenObjectRelations(draft.objectGraph).length > 0) return t.scenarioErrBrokenRelation;
  if (
    findBrokenStageObjectReferences(draft.objectGraph, draft.stageGraph).length > 0 ||
    findBrokenStageEdges(draft.stageGraph).length > 0
  ) {
    return t.scenarioErrBrokenNode;
  }
  if (findBrokenCapabilityBindings(draft.stageGraph, draft.capabilityBindings).length > 0) {
    return t.scenarioErrBrokenBinding;
  }
  if (
    findBrokenReviewGateReferences(draft.objectGraph, draft.reviewGates).length > 0 ||
    findBrokenNodeReviewGateReferences(draft.stageGraph, draft.reviewGates).length > 0
  ) {
    return t.scenarioErrBrokenGate;
  }
  return null;
}

/** 关系类型守卫，取值域来自 shared 的 `CREATIVE_OBJECT_RELATIONS`。 */
function isRelation(value: string): value is ScenarioObjectRelation["type"] {
  return CREATIVE_OBJECT_RELATIONS.includes(value as ScenarioObjectRelation["type"]);
}

/** 节点类型守卫，取值域来自 shared 的 `WORKFLOW_NODE_TYPES`。 */
function isNodeType(value: string): value is ScenarioStageGraph["nodes"][number]["type"] {
  return WORKFLOW_NODE_TYPES.includes(value as ScenarioStageGraph["nodes"][number]["type"]);
}

/** 节点动作守卫，取值域来自 shared 的 `CREATIVE_OBJECT_ACTIONS`。 */
function isAction(value: string): value is ScenarioStageGraph["nodes"][number]["actions"][number] {
  return CREATIVE_OBJECT_ACTIONS.includes(
    value as ScenarioStageGraph["nodes"][number]["actions"][number],
  );
}

/**
 * provider 类别守卫。取值域是这里写死的四个字面量，与 shared 的 `CONNECTION_KINDS` 重复，
 * 新增类别时两处都要改（schema 那边是 `z.enum`，写错会在保存时报无效输入）。
 */
function isProviderKind(
  value: string,
): value is ScenarioCapabilityBinding["providerKinds"][number] {
  return ["text", "image", "video", "tts"].includes(value);
}
