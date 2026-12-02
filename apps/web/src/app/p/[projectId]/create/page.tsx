"use client";

/**
 * 快速创建页读取当前项目类型和已保存的计划。已有计划直接打开制作台，
 * 新计划沿用项目类型。独立挂载时选场景并调用 create-with-plan。
 * 提交沿用同一次挂载的 requestId。页面读取失败时提供重试。
 */

import { api } from "@/lib/api";
import { fetchPlanSummary } from "@/lib/client/productionRuns";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Clapperboard, Gamepad2, Megaphone } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/** 可选场景，顺序就是界面上的展示顺序；`id` 与项目类型、场景目录里的 id 同值；标题与说明走字典。 */
const SCENARIOS = [
  {
    id: "ad_series" as const,
    icon: Megaphone,
    titleKey: "scenario_ad_series" as const,
    descKey: "createScenarioDescAdSeries" as const,
  },
  {
    id: "game_promo" as const,
    icon: Gamepad2,
    titleKey: "scenario_game_promo" as const,
    descKey: "createScenarioDescGamePromo" as const,
  },
  {
    id: "comic_drama" as const,
    icon: Clapperboard,
    titleKey: "scenario_comic_drama" as const,
    descKey: "createScenarioDescComicDrama" as const,
  },
];

/** `create-with-plan` 与 `plans` 的返回形状；`reused` 为真表示命中了幂等重放。 */
interface CreateResponse {
  projectId: string;
  planId: string;
  revision: number;
  reused?: boolean;
}

/**
 * 快速创建页：选场景类型、填创意简介，一次提交把项目与初始计划建好，然后跳进制作页。
 *
 * `projectId` 在本路由下必然存在，所以实际总是走「给已有项目建计划」；没有项目时新建项目与
 * 从简介首行取标题的那半边，只有把本页挂到没有项目参数的路径下才会用到。
 * `requestId` 每个挂载期只生成一次，是服务端的幂等键：重复点击同一个 requestId 的提交不会
 * 建出第二份计划。
 */
export default function CreatePage() {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { projectId } = useParams<{ projectId: string }>();

  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () =>
      api<{ project: { name: string; projectType: string } }>(`/api/projects/${projectId}`),
    enabled: Boolean(projectId),
  });
  const plan = useQuery({
    queryKey: ["creativePlan", projectId, "current"],
    queryFn: async () => {
      const result = await fetchPlanSummary(projectId);
      if (result.ok) return result.value;
      if (result.error === "not_found") return null;
      throw new Error(result.message || result.error);
    },
    enabled: Boolean(projectId),
  });
  const existingPlanHref = plan.data?.planId
    ? `/p/${projectId}/production?planId=${encodeURIComponent(plan.data.planId)}`
    : null;
  useEffect(() => {
    if (existingPlanHref) router.replace(existingPlanHref);
  }, [existingPlanHref, router]);

  const [chosenScenario, setScenario] = useState<string>("ad_series");
  const projectScenario = SCENARIOS.find(
    (option) => option.id === project.data?.project.projectType,
  );
  const scenario = projectId ? projectScenario?.id : chosenScenario;
  const [brief, setBrief] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [requestId] = useState(() => `create-plan-${crypto.randomUUID()}`);

  const createMutation = useMutation({
    mutationFn: async () => {
      // 有 projectId 就给已有项目建计划；没有才建项目。两者的 body 形状不同：只有新建项目
      // 才带 title（取简介首行，最多 80 字，空则用 New Production）。
      const endpoint = projectId
        ? `/api/projects/${projectId}/plans`
        : "/api/projects/create-with-plan";

      return api<CreateResponse>(endpoint, {
        method: "POST",
        json: {
          scenario,
          brief,
          requestId,
          ...(projectId ? {} : { title: brief.split("\n")[0]?.slice(0, 80) || "New Production" }),
        },
      });
    },
    onSuccess: (data) => {
      // 直接进制作页，并带上计划 id 让那边定位到刚建的计划
      const targetProjectId = data.projectId;
      void queryClient.invalidateQueries({ queryKey: ["creativePlan", targetProjectId] });
      router.replace(`/p/${targetProjectId}/production?planId=${encodeURIComponent(data.planId)}`);
    },
    onError: (err: Error) => {
      // 另一窗口可能已在表单打开后建好计划，重新读回项目当前计划。
      if (projectId && err.message === "already_exists") void plan.refetch();
      setError(err.message);
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    // 空简介不发请求（按钮也禁用，这里再兜一次粘贴后直接回车的路径）
    if (!scenario || !brief.trim() || createMutation.isPending) return;
    createMutation.mutate();
  };

  return (
    <div className="create-page stage-create-screen">
      <header className="create-page-header">
        <h1 className="create-page-title">{t.createPageTitle}</h1>
        {projectScenario ? (
          <span className="create-project-type" title={t.studioProjectType}>
            <projectScenario.icon size={16} aria-hidden="true" />
            <strong>{t[projectScenario.titleKey]}</strong>
          </span>
        ) : !projectId ? (
          <p className="create-page-subtitle">{t.createPageSubtitle}</p>
        ) : null}
      </header>

      {projectId && (project.isError || plan.isError) ? (
        <div className="stage-card space-y-3">
          <p role="alert">{t.errNetwork}</p>
          <button
            className="btn-ghost"
            type="button"
            onClick={() => {
              void project.refetch();
              void plan.refetch();
            }}
          >
            {t.retry}
          </button>
        </div>
      ) : projectId && (plan.isPending || project.isPending) ? (
        <output className="stage-card">{t.loading}</output>
      ) : existingPlanHref || (projectId && !projectScenario) ? (
        <Link className="btn w-fit" href={existingPlanHref || `/p/${projectId}/production`}>
          {t.studioOpenProduction} <ArrowRight size={16} aria-hidden="true" />
        </Link>
      ) : (
        <form className="create-page-form" onSubmit={handleSubmit}>
          {/* 场景选择 */}
          {!projectScenario && (
            <fieldset className="create-scenario-fieldset">
              <legend className="create-fieldset-label">
                {projectId ? t.studioProjectType : t.createScenarioLegend}
              </legend>
              <div className="create-scenario-options">
                {SCENARIOS.map((s) => (
                  <label
                    key={s.id}
                    className={`create-scenario-card ${scenario === s.id ? "create-scenario-card--selected" : ""}`}
                  >
                    <input
                      type="radio"
                      name="scenario"
                      value={s.id}
                      checked={scenario === s.id}
                      onChange={() => setScenario(s.id)}
                      className="create-scenario-radio"
                    />
                    <s.icon size={18} aria-hidden="true" />
                    <strong>{t[s.titleKey]}</strong>
                    <span className="create-scenario-desc">{t[s.descKey]}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          {/* 创意简介输入 */}
          <fieldset className="create-brief-fieldset">
            <label htmlFor="create-brief" className="create-fieldset-label">
              {t.createBriefLabel}
            </label>
            <textarea
              id="create-brief"
              className="create-brief-input"
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
              placeholder={t.createBriefPlaceholder}
              rows={4}
              maxLength={20000}
            />

            {/* 提交失败时的错误提示 */}
            <div className="create-submit-row">
              <span className="create-brief-hint">{t.createBriefHint}</span>
              {error ? (
                <p className="create-error" data-testid="create-error">
                  {error}
                </p>
              ) : null}

              {/* 提交 */}
              <button
                type="submit"
                className="create-submit"
                disabled={!brief.trim() || createMutation.isPending}
              >
                {createMutation.isPending ? t.createSubmitting : t.createSubmit}
                <ArrowRight size={16} aria-hidden="true" />
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}
