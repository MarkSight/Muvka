"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { api } from "@/lib/api";
import { invalidateQuery } from "@/lib/client/queryInvalidation";
import { useI18n } from "@/lib/i18n/provider";
import {
  SKILL_ROUTE_DIMENSIONS,
  type SkillRouteDimension,
  type SkillRouteRow,
  type SkillRouteSlot,
  type SkillRouteUpsert,
} from "@markartland/shared/skillRoute";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";

interface SkillRouteSummaryDto {
  row: SkillRouteRow;
  builtin: boolean;
  overridden: boolean;
}

interface SlotDeclarationDto {
  slot: SkillRouteSlot;
  required: boolean;
  ladder: SkillRouteDimension[][];
  consumers: string[];
}

interface SkillRoutesDto {
  slots: Record<SkillRouteSlot, SlotDeclarationDto>;
  routes: SkillRouteSummaryDto[];
}

type Draft = SkillRouteUpsert & { id: string | null };

/**
 * 设置 → 技能路由：技能路由矩阵的配置面。行按 slot 分组展示；每个 slot 的
 * 条件层级直接渲染服务端下发的访问顺序声明（UI 可见层数 == 实际查找层数）。
 * 内置行编辑 = 写 shadow 覆盖行，重置 = 删除覆盖行；同键同优先级保存被 409 拒绝。
 */
export function SkillRoutesSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [editing, setEditing] = useState<Draft | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const data = useQuery({
    queryKey: ["skill-routes"],
    queryFn: () => api<SkillRoutesDto>("/api/settings/skill-routes"),
  });
  const skills = useQuery({
    queryKey: ["skills"],
    queryFn: () => api<{ skills: { name: string }[] }>("/api/skills"),
  });

  const refresh = invalidateQuery(queryClient, ["skill-routes"]);

  const save = useMutation({
    mutationFn: (draft: Draft) => {
      const { id, ...body } = draft;
      return id
        ? api(`/api/settings/skill-routes/${id}`, { method: "PUT", json: body })
        : api("/api/settings/skill-routes", { method: "POST", json: body });
    },
    onSuccess: () => {
      refresh();
      setEditing(null);
      setSaveError(null);
    },
    onError: (error: Error) => setSaveError(error.message),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/settings/skill-routes/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      setEditing(null);
    },
  });

  if (!data.data) {
    return <div className="p-4 text-sm text-neutral-400">{t.loading}</div>;
  }
  const slots = Object.values(data.data.slots);
  const routes = data.data.routes;

  if (editing) {
    const declaration = data.data.slots[editing.slot];
    const dimensionSet = new Set(declaration.ladder.flat());
    return (
      <div className="space-y-3 p-1" data-testid="skill-route-editor">
        <h3 className="text-sm font-semibold">
          {editing.id ? t.skillRouteEdit : t.skillRouteNew} · {slotLabel(t, editing.slot)}
        </h3>
        <p className="text-xs text-neutral-400">
          {t.skillRouteLadder}：
          {declaration.ladder.map((level) => `[${level.join(" + ")}]`).join(" → ")}
        </p>
        <div className="grid grid-cols-2 gap-2">
          {SKILL_ROUTE_DIMENSIONS.filter((dimension) => dimensionSet.has(dimension)).map(
            (dimension) => (
              <label key={dimension} className="text-xs">
                <span className="mb-1 block text-neutral-400">{dimensionLabel(t, dimension)}</span>
                <input
                  className="w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm"
                  value={editing[dimension] ?? ""}
                  onChange={(event) =>
                    setEditing({ ...editing, [dimension]: event.target.value || null })
                  }
                />
              </label>
            ),
          )}
          <label className="text-xs">
            <span className="mb-1 block text-neutral-400">{t.skillRouteSkill}</span>
            <input
              className="w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm"
              list="skill-route-skill-names"
              value={editing.skillName}
              onChange={(event) => setEditing({ ...editing, skillName: event.target.value })}
            />
            <datalist id="skill-route-skill-names">
              {(skills.data?.skills ?? []).map((skill) => (
                <option key={skill.name} value={skill.name} />
              ))}
            </datalist>
          </label>
          <label className="text-xs">
            <span className="mb-1 block text-neutral-400">{t.skillRoutePriority}</span>
            <input
              type="number"
              className="w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm"
              value={editing.priority}
              onChange={(event) =>
                setEditing({ ...editing, priority: Number(event.target.value) || 0 })
              }
            />
          </label>
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={editing.enabled}
              onChange={(event) => setEditing({ ...editing, enabled: event.target.checked })}
            />
            {t.skillRouteEnabled}
          </label>
        </div>
        {saveError && (
          <p className="text-xs text-red-400" data-testid="skill-route-save-error">
            {saveError}
          </p>
        )}
        <div className="flex gap-2">
          <button
            type="button"
            className="rounded bg-blue-600 px-3 py-1 text-sm text-white disabled:opacity-50"
            disabled={!editing.skillName.trim() || save.isPending}
            onClick={() => save.mutate(editing)}
          >
            {t.save}
          </button>
          <button
            type="button"
            className="rounded border border-neutral-600 px-3 py-1 text-sm"
            onClick={() => {
              setEditing(null);
              setSaveError(null);
            }}
          >
            {t.cancel}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5 p-1" data-testid="skill-routes-section">
      <p className="text-xs text-neutral-400">{t.skillRoutesIntro}</p>
      {slots.map((declaration) => {
        const slotRoutes = routes.filter((item) => item.row.slot === declaration.slot);
        return (
          <section key={declaration.slot} className="space-y-2">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold">{slotLabel(t, declaration.slot)}</h3>
                <p className="text-[11px] text-neutral-500">
                  {t.skillRouteLadder}：
                  {declaration.ladder.map((level) => `[${level.join(" + ")}]`).join(" → ")}
                </p>
              </div>
              <button
                type="button"
                className="flex items-center gap-1 rounded border border-neutral-600 px-2 py-1 text-xs"
                onClick={() => {
                  setSaveError(null);
                  setEditing({
                    id: null,
                    slot: declaration.slot,
                    projectType: null,
                    targetKind: null,
                    artStyle: null,
                    genre: null,
                    modelRef: null,
                    skillName: "",
                    sectionKey: null,
                    priority: 0,
                    enabled: true,
                  });
                }}
              >
                <Plus size={12} /> {t.skillRouteNew}
              </button>
            </div>
            <table className="w-full text-left text-xs">
              <thead className="text-neutral-500">
                <tr>
                  <th className="py-1 pr-2">{t.skillRouteConditions}</th>
                  <th className="py-1 pr-2">{t.skillRouteSkill}</th>
                  <th className="py-1 pr-2">{t.skillRoutePriority}</th>
                  <th className="py-1 pr-2">{t.skillRouteState}</th>
                  <th className="py-1" />
                </tr>
              </thead>
              <tbody>
                {slotRoutes.map(({ row, builtin, overridden }) => (
                  <tr key={row.id} className="border-t border-neutral-800">
                    <td className="py-1 pr-2">
                      {SKILL_ROUTE_DIMENSIONS.filter((dimension) => row[dimension]).map(
                        (dimension) => (
                          <span
                            key={dimension}
                            className="mr-1 rounded bg-neutral-800 px-1.5 py-0.5"
                          >
                            {dimensionLabel(t, dimension)}={row[dimension]}
                          </span>
                        ),
                      )}
                      {SKILL_ROUTE_DIMENSIONS.every((dimension) => !row[dimension]) && (
                        <span className="text-neutral-500">—</span>
                      )}
                    </td>
                    <td className="py-1 pr-2 font-mono">{row.skillName}</td>
                    <td className="py-1 pr-2">{row.priority}</td>
                    <td className="py-1 pr-2">
                      {!row.enabled && (
                        <span className="text-neutral-500">{t.skillRouteDisabled}</span>
                      )}
                      {row.enabled && builtin && !overridden && (
                        <span className="text-neutral-400">{t.scenarioBuiltin}</span>
                      )}
                      {row.enabled && overridden && (
                        <span className="text-amber-400">{t.scenarioOverridden}</span>
                      )}
                      {row.enabled && !builtin && (
                        <span className="text-blue-400">{t.skillRouteCustom}</span>
                      )}
                    </td>
                    <td className="py-1 text-right">
                      <button
                        type="button"
                        aria-label={t.skillRouteEdit}
                        className="mr-2 text-neutral-400 hover:text-white"
                        onClick={() => {
                          setSaveError(null);
                          setEditing({
                            id: row.id,
                            slot: row.slot,
                            projectType: row.projectType ?? null,
                            targetKind: row.targetKind ?? null,
                            artStyle: row.artStyle ?? null,
                            genre: row.genre ?? null,
                            modelRef: row.modelRef ?? null,
                            skillName: row.skillName,
                            sectionKey: row.sectionKey ?? null,
                            priority: row.priority,
                            enabled: row.enabled,
                          });
                        }}
                      >
                        <Pencil size={12} />
                      </button>
                      {(overridden || !builtin) && (
                        <button
                          type="button"
                          aria-label={builtin ? t.skillRouteReset : t.delete}
                          className="text-neutral-400 hover:text-red-400"
                          onClick={async () => {
                            if (
                              await confirm(builtin ? t.skillRouteResetConfirm : t.deleteConfirm)
                            ) {
                              remove.mutate(row.id);
                            }
                          }}
                        >
                          {builtin ? <RotateCcw size={12} /> : <Trash2 size={12} />}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        );
      })}
      {dialog}
    </div>
  );
}

function slotLabel(t: Record<string, string>, slot: SkillRouteSlot): string {
  const labels: Record<SkillRouteSlot, string> = {
    style_pack: t.skillRouteSlotStylePack ?? slot,
    genre_pack: t.skillRouteSlotGenrePack ?? slot,
    general_technique: t.skillRouteSlotGeneralTechnique ?? slot,
    workflow_skill: t.skillRouteSlotWorkflowSkill ?? slot,
    pedagogy_pack: t.skillRouteSlotPedagogyPack ?? slot,
    brand_guideline: t.skillRouteSlotBrandGuideline ?? slot,
    game_mechanic: t.skillRouteSlotGameMechanic ?? slot,
    production_policy: t.skillRouteSlotProductionPolicy ?? slot,
  };
  return labels[slot];
}

function dimensionLabel(t: Record<string, string>, dimension: SkillRouteDimension): string {
  const labels: Record<SkillRouteDimension, string> = {
    projectType: t.skillRouteDimProjectType ?? dimension,
    targetKind: t.skillRouteDimTargetKind ?? dimension,
    artStyle: t.skillRouteDimArtStyle ?? dimension,
    genre: t.skillRouteDimGenre ?? dimension,
    modelRef: t.skillRouteDimModelRef ?? dimension,
  };
  return labels[dimension];
}
