"use client";

/**
 * 设置 → 技能路由页签的 owner：技能路由矩阵的配置面。
 *
 * 数据来源：`GET /api/settings/skill-routes`（一次下发 slot 声明与全部生效行）与技能名查询（输入补全）。
 * 保存、删除后只失效路由矩阵查询。
 * 不变量：每个 slot 的条件层级直接渲染服务端下发的访问顺序声明（UI 可见层数 == 实际查找层数），
 * 前端不重算梯级；编辑器只渲染该 slot 声明里出现过的维度（`dimensionSet`）。
 * 内置行编辑 = 写覆盖行，重置 = 删覆盖行；同键同优先级保存被服务端以 409 `skill_route_conflict` 拒绝，
 * 界面把路由返回的 `message` 原样显示。
 * 边界：这里只做 CRUD，不解释某次生成最终选中了哪条路由；那属于查找层（`lib/server/skillRouting`）。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { api } from "@/lib/api";
import { invalidateQuery } from "@/lib/client/queryInvalidation";
import { taskSubmissionErrorMessage } from "@/lib/client/taskSubmission";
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
  /** 代码里兜底的内置行；被覆盖时 `overridden` 为真。 */
  builtin: boolean;
  /** 存在覆盖行；「重置」就是把这行删掉，露出内置默认值。 */
  overridden: boolean;
}

interface SlotDeclarationDto {
  slot: SkillRouteSlot;
  /** 未命中任何层级时：true 抛 `skill_route_miss`，false 表示该 slot 可以省略。 */
  required: boolean;
  /** 访问顺序声明：外层是级，内层是同级的维度集合，逐级 first-hit。 */
  ladder: SkillRouteDimension[][];
  /** 该 slot 的消费方，排障时用来定位「谁会用到这条路由」。 */
  consumers: string[];
}

interface SkillRoutesDto {
  slots: Record<SkillRouteSlot, SlotDeclarationDto>;
  routes: SkillRouteSummaryDto[];
}

type Draft = SkillRouteUpsert & { id: string | null };

/**
 * 技能路由矩阵：行按 slot 分组展示，`editing` 非空时整页换成编辑器（`id` 为 null 表示新建）。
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
    onError: (error: Error) => setSaveError(taskSubmissionErrorMessage(error, t)),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/settings/skill-routes/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      setEditing(null);
      setSaveError(null);
    },
    // 行上发起的重置/删除曾经静默失败；同样落进那条行内错误条（编辑态与列表态各渲染一份）。
    onError: (error: Error) => setSaveError(taskSubmissionErrorMessage(error, t)),
  });

  // 查询失败是可重试的一次性故障，给显式的失败态加重试，不与加载态混在一起（静默降级禁止）。
  if (data.isError) {
    return (
      <div className="space-y-2 p-1">
        <p className="text-sm text-status-danger-fg">{t.skillRoutesLoadFailed}</p>
        <button type="button" className="btn-ghost" onClick={() => void data.refetch()}>
          {t.retry}
        </button>
      </div>
    );
  }
  if (!data.data) {
    return <div className="p-4 text-sm text-fg-muted">{t.loading}</div>;
  }
  const slots = Object.values(data.data.slots);
  const routes = data.data.routes;

  if (editing) {
    const declaration = data.data.slots[editing.slot];
    const dimensionSet = new Set(declaration.ladder.flat());
    return (
      <div className="space-y-3 p-1" data-testid="skill-route-editor">
        <h3 className="text-sm font-medium">
          {editing.id ? t.skillRouteEdit : t.skillRouteNew} · {slotLabel(t, editing.slot)}
        </h3>
        <p className="text-xs text-fg-muted">
          {t.skillRouteLadder}：
          {declaration.ladder.map((level) => `[${level.join(" + ")}]`).join(" → ")}
        </p>
        <div className="grid grid-cols-2 gap-2">
          {SKILL_ROUTE_DIMENSIONS.filter((dimension) => dimensionSet.has(dimension)).map(
            (dimension) => (
              <label key={dimension} className="text-xs">
                <span className="mb-1 block text-fg-muted">{dimensionLabel(t, dimension)}</span>
                <input
                  className="input"
                  value={editing[dimension] ?? ""}
                  onChange={(event) =>
                    setEditing({ ...editing, [dimension]: event.target.value || null })
                  }
                />
              </label>
            ),
          )}
          <label className="text-xs">
            <span className="mb-1 block text-fg-muted">{t.skillRouteSkill}</span>
            <input
              className="input"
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
            <span className="mb-1 block text-fg-muted">{t.skillRoutePriority}</span>
            <input
              type="number"
              className="input"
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
          <p className="text-xs text-status-danger-fg" data-testid="skill-route-save-error">
            {saveError}
          </p>
        )}
        <div className="flex gap-2">
          <button
            type="button"
            className="btn btn-sm"
            disabled={!editing.skillName.trim() || save.isPending}
            onClick={() => save.mutate(editing)}
          >
            {t.save}
          </button>
          <button
            type="button"
            className="btn btn-outline btn-sm"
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
      <p className="text-xs text-fg-muted">{t.skillRoutesIntro}</p>
      {/* 列表态的行内错误条：重置/删除失败落在这里（编辑态里另有带 data-testid 的一份）。 */}
      {saveError && <p className="text-xs text-status-danger-fg">{saveError}</p>}
      {slots.map((declaration) => {
        const slotRoutes = routes.filter((item) => item.row.slot === declaration.slot);
        return (
          <section key={declaration.slot} className="space-y-2">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-medium">{slotLabel(t, declaration.slot)}</h3>
                <p className="text-11 text-fg-subtle">
                  {t.skillRouteLadder}：
                  {declaration.ladder.map((level) => `[${level.join(" + ")}]`).join(" → ")}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-outline btn-xs"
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
              <thead className="text-fg-subtle">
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
                  <tr key={row.id} className="border-t border-line">
                    <td className="py-1 pr-2">
                      {SKILL_ROUTE_DIMENSIONS.filter((dimension) => row[dimension]).map(
                        (dimension) => (
                          <span
                            key={dimension}
                            className="mr-1 inline-block rounded-full bg-chip px-1.5 py-0.5"
                          >
                            {dimensionLabel(t, dimension)}={row[dimension]}
                          </span>
                        ),
                      )}
                      {SKILL_ROUTE_DIMENSIONS.every((dimension) => !row[dimension]) && (
                        <span className="text-fg-subtle">—</span>
                      )}
                    </td>
                    <td className="py-1 pr-2 font-mono">{row.skillName}</td>
                    <td className="py-1 pr-2 tabular-nums">{row.priority}</td>
                    <td className="py-1 pr-2">
                      {!row.enabled && (
                        <span className="text-fg-subtle">{t.skillRouteDisabled}</span>
                      )}
                      {row.enabled && builtin && !overridden && (
                        <span className="text-fg-muted">{t.scenarioBuiltin}</span>
                      )}
                      {row.enabled && overridden && (
                        <span className="text-status-warning-fg">{t.scenarioOverridden}</span>
                      )}
                      {row.enabled && !builtin && (
                        <span className="text-accent-fg">{t.skillRouteCustom}</span>
                      )}
                    </td>
                    <td className="py-1 text-right">
                      <button
                        type="button"
                        aria-label={t.skillRouteEdit}
                        className="btn-ghost btn-xs mr-2"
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
                          className="btn-ghost btn-xs text-status-danger-fg"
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

/** slot 的界面文案；字典缺项时回落成 slot id（新增 slot 至少还能看见名字）。 */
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

/** 条件维度的界面文案；字典缺项时回落成维度名。 */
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
