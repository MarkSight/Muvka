"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { api } from "@/lib/api";
import { invalidateQuery } from "@/lib/client/queryInvalidation";
import { useI18n } from "@/lib/i18n/provider";
import type { Dict } from "@/lib/i18n/dictionaries";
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
 * Settings → Scenarios: the admin surface where scenario compositions are
 * configured (menus/stages, docked panel, injected skills, entry page, agent
 * role prompt) and published to the project-creation entry. Builtin scenarios
 * are edited as override rows shadowing the code defaults; reset removes the
 * override.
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

  // invalidateQuery returns the invalidation thunk itself (built for onSuccess).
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
    },
  });

  const publishToggle = useMutation({
    mutationFn: (scenario: ScenarioSummaryDto) => {
      const { builtin, overridden, available, entryStage, id, ...config } = scenario;
      return api(`/api/scenarios/${id}`, {
        method: "PUT",
        json: { ...config, published: !scenario.published },
      });
    },
    onSuccess: refresh,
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
        <h3 className="text-sm font-semibold text-white">{t.scenariosSection}</h3>
        <button
          type="button"
          className="btn flex items-center gap-1"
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
                customTaskTypes: [],
              },
            })
          }
        >
          <Plus size={14} />
          {t.scenarioNew}
        </button>
      </div>

      <div className="space-y-2">
        {(scenarios.data?.scenarios ?? []).map((scenario) => {
          const Icon = stageIcon(scenario.icon);
          const display = summaryDisplay(scenario);
          return (
            <div key={scenario.id} className="panel flex items-center gap-3 p-3">
              <Icon size={18} className="shrink-0 text-zinc-400" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium text-white">
                    {scenarioDisplayName(display, t as Record<string, string>)}
                  </span>
                  {scenario.builtin && (
                    <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] text-zinc-400">
                      {t.scenarioBuiltin}
                    </span>
                  )}
                  {scenario.overridden && (
                    <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[10px] text-accent">
                      {t.scenarioOverridden}
                    </span>
                  )}
                </div>
                <p className="truncate text-xs text-zinc-500">
                  {scenarioDisplayDescription(display, t as Record<string, string>) || "—"}
                  {" · "}
                  {scenario.stages.length > 0
                    ? scenario.stages
                        .map((stage) => stageLabel(stage.id, t as Record<string, string>))
                        .join(" / ")
                    : t.comingSoon}
                </p>
              </div>
              <label className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-400">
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
                      customTaskTypes: scenario.customTaskTypes,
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
                  className="btn-ghost p-1.5 text-zinc-500 hover:text-red-300"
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

function stageLabel(stageId: string, t: Record<string, string>): string {
  const capability = STAGE_CAPABILITIES.find((stage) => stage.id === stageId);
  return (capability && t[capability.labelKey]) || stageId;
}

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
          <span className="text-xs text-zinc-400">{t.scenarioName}</span>
          <input
            className="input"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-zinc-400">{t.scenarioIcon}</span>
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
        <span className="text-xs text-zinc-400">{t.scenarioDescriptionLabel}</span>
        <input
          className="input"
          value={draft.description}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
        />
      </label>

      <div className="space-y-1">
        <span className="text-xs text-zinc-400">{t.scenarioStagesLabel}</span>
        <div className="space-y-1">
          {draft.stages.map((stage, index) => (
            <div
              key={stage.id}
              className="flex items-center gap-2 rounded-md border border-edge px-2 py-1.5"
            >
              <input type="checkbox" checked onChange={() => toggleStage(stage.id)} />
              <span className="flex-1 text-sm text-zinc-200">
                {stageLabel(stage.id, t as Record<string, string>)}
              </span>
              <label className="flex items-center gap-1 text-[11px] text-zinc-500">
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
                  className="btn-ghost flex items-center gap-1 text-xs"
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
          <span className="text-xs text-zinc-400">{t.scenarioEntryStage}</span>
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
        <label className="flex items-end gap-2 pb-2 text-sm text-zinc-300">
          <input
            type="checkbox"
            checked={draft.published}
            onChange={(e) => setDraft({ ...draft, published: e.target.checked })}
          />
          {t.scenarioPublishToggle}
        </label>
      </div>

      <div className="space-y-1">
        <span className="text-xs text-zinc-400">{t.scenarioSkills}</span>
        <label className="flex items-center gap-2 text-sm text-zinc-300">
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
              <label key={skill.name} className="flex items-center gap-2 text-xs text-zinc-400">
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
        <span className="text-xs text-zinc-400">{t.scenarioRolePrompt}</span>
        <textarea
          className="input min-h-24 resize-y"
          value={draft.rolePrompt ?? ""}
          onChange={(e) => setDraft({ ...draft, rolePrompt: e.target.value || null })}
        />
      </label>

      <div className="space-y-3 rounded-md border border-edge p-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-zinc-300">
            {tr.scenarioWorkflowObjects ?? t.scenarioWorkflowObjects}
          </span>
          <span className="text-[11px] text-zinc-500">
            {draft.objectGraph.objects.length} / {CREATIVE_OBJECT_CAPABILITIES.length}
          </span>
        </div>
        <div className="grid max-h-48 grid-cols-2 gap-2 overflow-y-auto md:grid-cols-3">
          {CREATIVE_OBJECT_CAPABILITIES.map((object) => {
            const checked = draft.objectGraph.objects.includes(object.id);
            return (
              <label
                key={object.id}
                className="flex min-w-0 items-start gap-2 rounded border border-edge px-2 py-1.5 text-xs text-zinc-300"
              >
                <input type="checkbox" checked={checked} onChange={() => toggleObject(object.id)} />
                <span className="min-w-0">
                  <span className="block truncate text-zinc-200">{object.label}</span>
                  <span className="block truncate text-[10px] text-zinc-500">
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

      {(localError || error) && <p className="text-xs text-red-400">{localError ?? error}</p>}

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
      <span className="text-xs text-zinc-400">{label}</span>
      <textarea
        className="input resize-y font-mono text-xs"
        rows={rows}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function serializeRelations(graph: ScenarioObjectGraph): string {
  return graph.relations
    .map((relation) => joinParts(relation.from, relation.to, relation.type))
    .join("\n");
}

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

function serializeEdges(graph: ScenarioStageGraph): string {
  return graph.edges.map((edge) => joinParts(edge.from, edge.to)).join("\n");
}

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

function serializeReviewGates(gates: ScenarioReviewGate[]): string {
  return gates
    .map((gate) =>
      joinParts(gate.id, gate.label, gate.objectIds.join(","), gate.requiredBefore.join(",")),
    )
    .join("\n");
}

function joinParts(...parts: string[]): string {
  return parts.join(" | ");
}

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

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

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

function isRelation(value: string): value is ScenarioObjectRelation["type"] {
  return CREATIVE_OBJECT_RELATIONS.includes(value as ScenarioObjectRelation["type"]);
}

function isNodeType(value: string): value is ScenarioStageGraph["nodes"][number]["type"] {
  return WORKFLOW_NODE_TYPES.includes(value as ScenarioStageGraph["nodes"][number]["type"]);
}

function isAction(value: string): value is ScenarioStageGraph["nodes"][number]["actions"][number] {
  return CREATIVE_OBJECT_ACTIONS.includes(
    value as ScenarioStageGraph["nodes"][number]["actions"][number],
  );
}

function isProviderKind(
  value: string,
): value is ScenarioCapabilityBinding["providerKinds"][number] {
  return ["text", "image", "video", "tts"].includes(value);
}
