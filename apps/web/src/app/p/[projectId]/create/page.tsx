"use client";

import { api } from "@/lib/api";
import { useMutation } from "@tanstack/react-query";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";

/**
 * I-02 — one-click creation page.
 *
 * Shows scenario selection (comic_drama, game_promo, ad_series), accepts a
 * brief text (one sentence to full description), and creates a project + initial
 * plan in one flow. Navigates to the production workspace after creation.
 *
 * This is the entry point for a user who wants to jump straight into production
 * without going through the full script workspace.
 */

const SCENARIOS = [
  {
    id: "ad_series" as const,
    title: "广告系列",
    description: "为产品创建宣传视频，支持商品展示和品牌推广",
  },
  {
    id: "game_promo" as const,
    title: "游戏宣发",
    description: "为游戏创建宣传片，支持实机演示和概念展示",
  },
  {
    id: "comic_drama" as const,
    title: "漫剧",
    description: "创作漫画风格的叙事短片，支持原创和小说改编",
  },
];

interface CreateResponse {
  projectId: string;
  planId: string;
  revision: number;
  reused?: boolean;
}

export default function CreatePage() {
  const router = useRouter();
  const { projectId } = useParams<{ projectId: string }>();

  const [scenario, setScenario] = useState<string>("ad_series");
  const [brief, setBrief] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [requestId] = useState(() => `create-plan-${crypto.randomUUID()}`);

  const createMutation = useMutation({
    mutationFn: async () => {
      // In the unified creation flow, if we already have a projectId, we create
      // a plan for that existing project. Otherwise we create a new project.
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
      // Navigate to the production workspace.
      const targetProjectId = data.projectId;
      router.push(`/p/${targetProjectId}/production?planId=${data.planId}`);
    },
    onError: (err: Error) => {
      setError(err.message);
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!brief.trim()) return;
    createMutation.mutate();
  };

  return (
    <div className="create-page">
      <header className="create-page-header">
        <h1 className="create-page-title">快速创建</h1>
        <p className="create-page-subtitle">选择场景并输入创意简介，一键进入制作流程</p>
      </header>

      <form className="create-page-form" onSubmit={handleSubmit}>
        {/* Scenario Selection */}
        <fieldset className="create-scenario-fieldset">
          <legend className="create-fieldset-label">选择场景类型</legend>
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
                <strong>{s.title}</strong>
                <span className="create-scenario-desc">{s.description}</span>
              </label>
            ))}
          </div>
        </fieldset>

        {/* Brief Input */}
        <fieldset className="create-brief-fieldset">
          <label htmlFor="create-brief" className="create-fieldset-label">
            创意简介
          </label>
          <textarea
            id="create-brief"
            className="create-brief-input"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            placeholder="描述你的创意，一句话或详细说明都可以……"
            rows={4}
            maxLength={20000}
          />
          <span className="create-brief-hint">
            提供故事类型、角色设定或关键情节。AI 将辅助你完善创作计划。
          </span>
        </fieldset>

        {/* Error */}
        {error ? (
          <p className="create-error" data-testid="create-error">
            {error}
          </p>
        ) : null}

        {/* Submit */}
        <button
          type="submit"
          className="create-submit"
          disabled={!brief.trim() || createMutation.isPending}
        >
          {createMutation.isPending ? "创建中…" : "开始创建"}
        </button>
      </form>
    </div>
  );
}
