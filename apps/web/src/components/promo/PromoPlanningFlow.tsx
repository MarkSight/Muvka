"use client";

/**
 * 宣发策划流程面板：按顺序渲染世界圣经 / 叙事策略 / 片段计划三段创作文档。
 *
 * 数据通道：`GET` / `PUT /api/projects/:projectId/workspaces/<kind>` 读写工作区文档；片段计划的行走
 * `POST /api/projects/:projectId/clip-plan/rows/generate` 追加生成（只入队任务）；资产选项来自
 * `GET /api/projects/:projectId/assets?view=summary`，只在片段计划段启用。
 * 状态：每段卡片有 loading / error / empty / ready 四态，判定顺序见 `planningState`；空态给生成入口，
 * 出错只给一行文案。
 * 边界：保存带 `expectedVersion` 做乐观并发；生成委托后台 `creative_document_generation` 任务，本组件
 * 不生成内容。
 * 不变量：被 `apps/web/src/lib/i18n/dictionaries.test.ts` 与
 * `apps/web/src/lib/server/promoLiteralBoundaries.test.ts` 按源码文本扫描：源码里不得出现硬编码中文文案，
 * 也不得用中文展示名做相等比较。
 */

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import {
  type ClipPlanAssetOption,
  type ClipPlanOption,
  ClipPlanTable,
} from "@/components/promo/ClipPlanTable";
import { api } from "@/lib/api";
import { useWorkspaceTaskRefresh } from "@/lib/client/workspaceTaskRefresh";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { type ClipBrief, ClipBriefSchema } from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

/** 三段策划文档的工作区标识。 */
type PlanningKind = "skeleton" | "strategy" | "clip_plan";
/** 一段卡片可能的四态；判定顺序见 `planningState`。 */
type PlanningState = "loading" | "empty" | "ready" | "error";

/**
 * 四态判定：loading 优先于 error（首次加载还没结果时不先闪错误），error 优先于 ready；正文 trim 后为空
 * 算 empty，不算 ready。
 */
export function planningState(input: {
  isLoading: boolean;
  isError: boolean;
  content: string;
}): PlanningState {
  if (input.isLoading) return "loading";
  if (input.isError) return "error";
  return input.content.trim() ? "ready" : "empty";
}

interface WorkspaceResponse {
  workspace: {
    content: string;
    structured: Record<string, unknown>;
    version: number;
  } | null;
}

/** 三段创作文档；数组顺序即界面顺序，`titleKey` / `eyebrowKey` / `nextKey` 是标题、眉题与下一步提示的字典 key。 */
const kinds: Array<{
  kind: PlanningKind;
  titleKey: keyof Dict;
  eyebrowKey: keyof Dict;
  nextKey: keyof Dict;
}> = [
  {
    kind: "skeleton",
    eyebrowKey: "promoPlanningEyebrowSkeleton",
    titleKey: "docGamePromoWorldBible",
    nextKey: "promoPlanningSkeletonNext",
  },
  {
    kind: "strategy",
    eyebrowKey: "promoPlanningEyebrowStrategy",
    titleKey: "docGamePromoNarrativeStrategy",
    nextKey: "promoPlanningStrategyNext",
  },
  {
    kind: "clip_plan",
    eyebrowKey: "promoPlanningEyebrowClipPlan",
    titleKey: "docGamePromoClipPlan",
    nextKey: "promoPlanningClipPlanNext",
  },
];

/** 把一组 id 变成下拉选项：`label` 就是 id 本身，没有服务端枚举可查。 */
function optionList(values: string[]): ClipPlanOption[] {
  return values.map((id) => ({ id, label: id }));
}

/** 渲染三段策划卡片：世界圣经 → 叙事策略 → 片段计划。买量（`game_promo`）剧本页的整页内容。 */
export function PromoPlanningFlow({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const [active, setActive] = useState<PlanningKind>("skeleton");
  useWorkspaceTaskRefresh(projectId);
  useEffect(() => {
    const readHash = () => {
      const match = kinds.find(({ kind }) => "#" + kind.replace("_", "-") === window.location.hash);
      setActive(match?.kind ?? "skeleton");
    };
    readHash();
    window.addEventListener("hashchange", readHash);
    window.addEventListener("popstate", readHash);
    return () => {
      window.removeEventListener("hashchange", readHash);
      window.removeEventListener("popstate", readHash);
    };
  }, []);
  return (
    <div className="promo-planning-desk" data-testid="promo-planning-flow">
      <nav className="promo-planning-index" aria-label={t.script}>
        {kinds.map((spec) => {
          const href = "#" + spec.kind.replace("_", "-");
          return (
            <a
              key={spec.kind}
              href={href}
              className="stage-filter-choice"
              aria-current={active === spec.kind ? "location" : undefined}
              onClick={(event) => {
                if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
                event.preventDefault();
                if (window.location.hash !== href) window.history.pushState(null, "", href);
                setActive(spec.kind);
              }}
            >
              {t[spec.eyebrowKey]}
            </a>
          );
        })}
      </nav>
      {kinds.map((spec) => (
        <div key={spec.kind} hidden={active !== spec.kind} id={spec.kind.replace("_", "-")}>
          <PromoPlanningCard projectId={projectId} spec={spec} />
        </div>
      ))}
    </div>
  );
}

/**
 * 一段策划文档卡片：读工作区、解析配方行、保存编辑。
 *
 * query key 由 `workspace`、projectId、kind 三段组成；保存带当前 `version` 作为 `expectedVersion`，
 * 成功后只失效本段查询。配方行用 `ClipBriefSchema` 逐行校验，非法行整行丢弃。
 */
function PromoPlanningCard({
  projectId,
  spec,
}: {
  projectId: string;
  spec: (typeof kinds)[number];
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const workspace = useQuery({
    queryKey: ["workspace", projectId, spec.kind],
    queryFn: () => api<WorkspaceResponse>(`/api/projects/${projectId}/workspaces/${spec.kind}`),
  });
  const current = workspace.data?.workspace;
  const content = current?.content ?? "";
  const state = planningState({
    isLoading: workspace.isLoading,
    isError: workspace.isError,
    content,
  });
  const save = useMutation({
    mutationFn: (input: { content: string; structured?: Record<string, unknown> }) =>
      api(`/api/projects/${projectId}/workspaces/${spec.kind}`, {
        method: "PUT",
        json: {
          content: input.content,
          ...(input.structured ? { structured: input.structured } : {}),
          expectedVersion: current?.version ?? 0,
        },
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["workspace", projectId, spec.kind] }),
  });

  const structured = current?.structured ?? {};
  // 逐行校验，非法配方整行丢弃：坏一行不挡住其余行
  const rows = useMemo(() => {
    const rawRows = Array.isArray(structured.rows) ? structured.rows : [];
    return rawRows.flatMap((row) => {
      const parsed = ClipBriefSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
  }, [structured.rows]);
  const assets = useQuery({
    queryKey: ["assets", projectId, "promo-plan"],
    queryFn: () =>
      api<{
        assets: Array<{
          id: string;
          name: string;
          type: string;
          referenceImagePath?: string | null;
        }>;
      }>(`/api/projects/${projectId}/assets?view=summary`),
    // 只有片段计划段要选材；另外两段不请求资产
    enabled: spec.kind === "clip_plan",
  });
  const assetOptions: ClipPlanAssetOption[] = (assets.data?.assets ?? []).map((asset) => ({
    id: asset.id,
    name: asset.name,
    type: asset.type,
    thumbnailUrl: asset.referenceImagePath,
  }));
  // 候选项来自已有配方的取值：风格与钩子类型可以手填，没有服务端枚举可查
  const narrativeStyles = optionList(rows.map((row) => row.narrativeStyleId));
  const sceneStyles = optionList(rows.map((row) => row.sceneStyleId));
  const hookTypes = optionList(rows.map((row) => row.hookType));

  return (
    <section className="panel result-surface space-y-3 p-4" data-state={state}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-18 font-medium text-fg-heading">{t[spec.titleKey]}</h2>
          {state === "empty" && <p className="mt-1 text-12 text-fg-subtle">{t[spec.nextKey]}</p>}
        </div>
        {state === "empty" && spec.kind !== "clip_plan" && (
          <CreativeDocumentGenerateButton
            projectId={projectId}
            target={spec.kind}
            label={t.generateCurrentContent}
          />
        )}
      </div>
      {state === "loading" && <p className="text-14 text-fg-subtle">{t.loading}</p>}
      {state === "error" && (
        <p className="text-13 text-status-danger-fg">{t.promoPlanningLoadError}</p>
      )}
      {state === "empty" && spec.kind === "clip_plan" && <ClipPlanEmpty projectId={projectId} />}
      {state === "ready" && spec.kind !== "clip_plan" && (
        <MarkdownEditor
          content={content}
          heading={t[spec.titleKey]}
          saving={save.isPending}
          onSave={({ content: nextContent }) => save.mutateAsync({ content: nextContent })}
          heightClass="min-h-40"
        />
      )}
      {spec.kind === "clip_plan" && state !== "loading" && state !== "error" && (
        <ClipPlanTable
          rows={rows}
          assets={assetOptions}
          narrativeStyles={narrativeStyles}
          sceneStyles={sceneStyles}
          hookTypes={hookTypes}
          onChange={(nextRows) =>
            save.mutate({ content, structured: { ...structured, rows: nextRows } })
          }
        />
      )}
    </section>
  );
}

/** 片段计划空态：一个按钮触发追加生成；接口按任务去重，重复点击最多命中同一活动任务。 */
function ClipPlanEmpty({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const generate = useMutation({
    // 只要 1 条：批量补全走生成按钮，这里是「先来一条」的起步入口
    mutationFn: () =>
      api(`/api/projects/${projectId}/clip-plan/rows/generate`, {
        method: "POST",
        json: { count: 1 },
      }),
  });
  return (
    <button
      type="button"
      className="btn btn-secondary"
      disabled={generate.isPending}
      onClick={() => generate.mutate()}
    >
      {generate.isPending ? t.generating : t.promoPlanningGenerateFirst}
    </button>
  );
}
