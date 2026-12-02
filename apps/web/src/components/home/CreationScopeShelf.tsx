"use client";

/**
 * 首页草稿作用域架：未提交会话里用它选保存作用域（只剩项目卡片），已提交会话收成只读锁定 chip。
 *
 * UI owner：作用域区域的渲染 owner，只决定渲染卡片架子还是 chip——不取数、不持有状态。项目列表由
 * `CreationHomeShell` 备好传入（回收站行已剔除），「进入项目」的路由由 `@/lib/client/projects`
 * 的 `projectEntryHref` 按场景注册表解析（D-003/D-004/D-013）。
 *
 * 状态：只有 `committed` 与 `projects` 两个入参——`projects` 为空时渲染空态提示；没有独立的
 * loading / error 态，取数失败显示什么由父级决定。
 *
 * 不变量：
 *   1. 已提交会话不提供改作用域的入口（D-004）：`committed` 为真只走只读 chip，
 *      `onScopeChange` 也只对未提交会话上报选择，fork 语义在父级。
 *   2. 一张项目卡里「选作用域」和「进项目」是两个独立控件，卡片是容器而不是单个按钮：按钮不能
 *      嵌链接，已选中的卡再点一次是刻意的空操作，没有并排的入口链接就会变成死路。
 *   3. 不可访问的项目仍然显示，但不可选、不给入口链接，并在卡上写明原因。
 *
 * 历史：2026-09-24 修「第二次点击没法进入项目」——选中卡片的进入入口被吞掉，补了独立的 `<Link>`；
 * 2026-09-25 输入卡重设计后，私人卡、搜索/全部项目/新建项目次操作、草稿保留提示与「可选/已选」
 * 状态标签都移除，这一区域只剩项目选择。
 * 几何：卡片高 88px（D-003）；卡片列表在 `creationHome.css` 里分两档（<768 一列、≥768 两列）。
 * 无障碍（D-010）：真实 `<button>`/`<Link>`、`aria-pressed` 表示选中、44px 触控目标、可见焦点、
 * 长名字截断并留 `title`、文案全走 i18n。
 */

import { projectEntryHref } from "@/lib/client/projects";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { CreationScopeSelection } from "@muvka/shared";
import { ArrowRight, FolderOpen, Lock } from "lucide-react";
import Link from "next/link";
import {
  type ScopeShelfProject,
  formatActivityDate,
  scopeChipContent,
  scopeShelfCards,
} from "./creationScopeShelfModel";

/** 作用域架的入参；未提交的卡片架子与已提交的只读 chip 共用同一套。 */
export interface CreationScopeShelfProps {
  /** 已提交会话渲染只读锁定 chip，不再渲染架子；作用域此刻已不可变（D-004）。 */
  committed: boolean;
  /** 当前选中的草稿作用域；未提交会话里可改，已提交会话只用来生成 chip 文案。 */
  selectedScope: CreationScopeSelection;
  /** 最近项目，由 shell 备好（回收站行已剔除；不可访问的行保留但标为禁用）。 */
  projects: ScopeShelfProject[];
  /** 上报一次作用域选择；真的换作用域（fork）由父级决定。 */
  onScopeChange?: (selection: CreationScopeSelection) => void;
}

/**
 * 渲染未提交会话的项目卡片架子，或已提交会话的只读锁定 chip。
 *
 * 纯受控组件：不取数、不发请求，选择只经 `onScopeChange` 上报；`committed` 为真时该回调不会被调用。
 * 卡片顺序与截断（最多 4 张）由 `scopeShelfCards` 决定，这里不重排入参。
 */
export function CreationScopeShelf(props: CreationScopeShelfProps) {
  const { t } = useI18n();

  // D-004：已提交会话的作用域不可变，只渲染只读 chip。
  if (props.committed) {
    const chip = scopeChipContent(props.selectedScope, props.projects);
    const label = chip.kind === "private" ? t.creationScopePrivateCard : chip.label;
    return (
      <div className="creation-scope-chip" data-scope-chip={chip.kind} title={label}>
        <Lock size={13} aria-hidden="true" />
        <span className="min-w-0 break-words">{label}</span>
        <span className="sr-only" role="img" aria-label={t.creationScopeChipLockAria} />
      </div>
    );
  }

  const cards = scopeShelfCards(props.projects);

  return (
    <section className="creation-scope-shelf" aria-label={t.creationScopeShelfHeading}>
      <h2 className="studio-shelf-title">
        <FolderOpen size={16} aria-hidden="true" />
        {t.creationScopeShelfHeading}
      </h2>
      <div className="creation-scope-cards">
        {cards.map((project) => {
          const selected =
            props.selectedScope.kind === "project" && props.selectedScope.projectId === project.id;
          const label = interpolateMessage(t.creationScopeLastActivity, {
            date: formatActivityDate(project.latestActivityAt),
          });
          // 卡片是容器而不是单个按钮：「选作用域」与「进项目」是两个动作，而按钮不能嵌链接。
          // 选中态走 aria-pressed；入口是真正的 <a>，中键点击和「在新标签页打开」都还有效。
          return (
            <div
              key={project.id}
              className={`creation-scope-card h-[88px] ${
                selected ? "creation-scope-card-selected" : ""
              }`}
              data-scope-card="project"
              data-accessible={project.accessible ? "true" : "false"}
            >
              <button
                type="button"
                className="creation-scope-card-select"
                aria-pressed={selected}
                aria-disabled={project.accessible ? undefined : "true"}
                title={
                  project.accessible
                    ? project.name
                    : `${project.name} — ${t.creationScopeInaccessible}`
                }
                onClick={() => {
                  if (project.accessible)
                    props.onScopeChange?.({ kind: "project", projectId: project.id });
                }}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-13 text-fg-heading" title={project.name}>
                    {project.name}
                  </span>
                  <span
                    className="block truncate text-12 text-fg-subtle"
                    title={project.sceneLabel}
                  >
                    {project.sceneLabel}
                  </span>
                  <span className="block truncate text-12 text-fg-subtle">{label}</span>
                </span>
                {/* 2026-09-25 按需求去掉「可选/已选」状态标签：选中态由卡片高亮 +
                    aria-pressed 表达，只有不可访问的卡片还留一行状态说明。 */}
                {!project.accessible && (
                  <span className="text-12 text-fg-muted">{t.creationScopeInaccessible}</span>
                )}
              </button>
              {project.accessible && (
                <Link
                  href={projectEntryHref(project.id, project.projectType)}
                  className="creation-scope-card-open"
                  aria-label={interpolateMessage(t.creationScopeOpenProjectAria, {
                    name: project.name,
                  })}
                  title={t.creationScopeOpenProject}
                >
                  {t.creationScopeOpenProject}
                  <ArrowRight size={13} aria-hidden="true" />
                </Link>
              )}
            </div>
          );
        })}
        {cards.length === 0 && (
          <p className="creation-scope-empty">{t.creationScopeEmptyProjects}</p>
        )}
      </div>
    </section>
  );
}
