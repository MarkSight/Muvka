"use client";

/**
 * 一键创建页的 owner：选场景、写创意简介，提交后直接进制作工作区。
 *
 * 数据通道：只有一个 mutation。路由参数存在时 POST `plans`（给已有项目建计划），否则 POST
 * `create-with-plan`（建项目 + 建计划）；两者都以挂载时生成的 `requestId` 为幂等键，重放不会
 * 建第二份。成功后就跳到 `production` 并带上 `planId`，本页不发查询、不消费 SSE。
 * 状态集合：`error`（服务端消息原样显示）与 pending（提交期间禁用按钮并显示创建中）；没有加载
 * 骨架、空态与权限态。全部可见文案走 i18n 字典（en / zh / ja）。
 * 响应式：样式靠 `create-page*` 一组语义类名，本文件没有断点分支。
 * 动画：本页没有动画，也没有常驻动画。
 */

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation } from "@tanstack/react-query";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";

/** 可选场景，顺序就是界面上的展示顺序；`id` 与项目类型、场景目录里的 id 同值；标题与说明走字典。 */
const SCENARIOS = [
  {
    id: "ad_series" as const,
    titleKey: "scenario_ad_series" as const,
    descKey: "createScenarioDescAdSeries" as const,
  },
  {
    id: "game_promo" as const,
    titleKey: "scenario_game_promo" as const,
    descKey: "createScenarioDescGamePromo" as const,
  },
  {
    id: "comic_drama" as const,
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
  const { projectId } = useParams<{ projectId: string }>();

  const [scenario, setScenario] = useState<string>("ad_series");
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
      router.push(`/p/${targetProjectId}/production?planId=${data.planId}`);
    },
    onError: (err: Error) => {
      // 服务端消息原样展示：409/400 之类的稳定 code 已由 api() 转成可读文案
      setError(err.message);
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    // 空简介不发请求（按钮也禁用，这里再兜一次粘贴后直接回车的路径）
    if (!brief.trim()) return;
    createMutation.mutate();
  };

  return (
    <div className="create-page">
      <header className="create-page-header">
        <h1 className="create-page-title">{t.createPageTitle}</h1>
        <p className="create-page-subtitle">{t.createPageSubtitle}</p>
      </header>

      <form className="create-page-form" onSubmit={handleSubmit}>
        {/* 场景选择 */}
        <fieldset className="create-scenario-fieldset">
          <legend className="create-fieldset-label">{t.createScenarioLegend}</legend>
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
                <strong>{t[s.titleKey]}</strong>
                <span className="create-scenario-desc">{t[s.descKey]}</span>
              </label>
            ))}
          </div>
        </fieldset>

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
          <span className="create-brief-hint">{t.createBriefHint}</span>
        </fieldset>

        {/* 提交失败时的错误提示 */}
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
        </button>
      </form>
    </div>
  );
}
