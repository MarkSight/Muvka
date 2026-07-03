"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { api } from "@/lib/api";
import { invalidateQuery } from "@/lib/client/queryInvalidation";
import { useI18n } from "@/lib/i18n/provider";
import { STAGE_CAPABILITIES } from "@/lib/scenarios/catalog";
import {
  type ScenarioSummaryDto,
  scenarioDisplayDescription,
  scenarioDisplayName,
  summaryDisplay,
} from "@/lib/scenarios/display";
import { STAGE_ICONS, stageIcon } from "@/lib/scenarios/icons";
import type { ScenarioConfigUpdate, ScenarioStageConfig } from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";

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
  const [draft, setDraft] = useState(initial);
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

      {error && <p className="text-xs text-red-400">{error}</p>}

      <div className="flex gap-2">
        <button
          type="button"
          className="btn"
          disabled={!draft.name.trim() || saving}
          onClick={() => onSave(draft)}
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
