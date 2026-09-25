"use client";

/**
 * Creation scope shelf (首页会话式生成与项目选择 D-003/D-004/D-013, T-E06-F04-034).
 *
 * Uncommitted sessions render the shelf 20px below the input card. The shelf
 * now shows ONLY the existing project cards (up to 4 recent projects, 88px
 * tall, showing name, scene and last activity) under the
 * "已有项目" heading — the private card, the search / all-projects / new-project
 * secondary actions, the draft-kept notice and the 可选/已选 status label were
 * removed by request, so this region is purely a project picker.
 *
 * The default private scope is unchanged (D-002): the draft still starts in
 * `kind: "private"`; the shelf simply no longer offers a card to switch back.
 *
 * Each project card carries TWO independent actions (20260924 修复「第二次点击
 * 没法进入项目」): selecting it as the draft's save scope, and entering the
 * project itself. The card is therefore a container (not one <button>), because
 * a button may not nest a link, and selection must not swallow the entry
 * affordance — re-clicking an already-selected card is a no-op by design, so
 * without a separate entry link a selected card was a dead end.
 *
 * Committed sessions collapse the shelf into a read-only lock chip above the
 * composer. This component NEVER offers a way to rewrite a committed thread's
 * scope (D-004): `onScopeChange` only reports a selection for uncommitted
 * sessions and the parent owns the fork semantics.
 *
 * D-010: real buttons/links, 44px touch targets, visible focus, i18n labels,
 * long names truncate with a title fallback and break-words copy everywhere.
 */

import { projectEntryHref } from "@/lib/client/projects";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { CreationScopeSelection } from "@markartland/shared";
import { ArrowRight, Lock } from "lucide-react";
import Link from "next/link";
import {
  type ScopeShelfProject,
  formatActivityDate,
  scopeChipContent,
  scopeShelfCards,
} from "./creationScopeShelfModel";

export interface CreationScopeShelfProps {
  /** Committed sessions render the read-only lock chip instead of the shelf. */
  committed: boolean;
  /** Currently selected draft scope (uncommitted state only). */
  selectedScope: CreationScopeSelection;
  /** Recent projects as prepared by the shell (trashed rows already excluded). */
  projects: ScopeShelfProject[];
  /** Reports a scope selection; the parent decides the fork semantics. */
  onScopeChange?: (selection: CreationScopeSelection) => void;
}

export function CreationScopeShelf(props: CreationScopeShelfProps) {
  const { t } = useI18n();

  // D-004: a committed session's scope is immutable — read-only chip only.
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
      <p className="creation-scope-field-label">{t.creationScopeShelfHeading}</p>
      <div className="creation-scope-cards">
        {cards.map((project) => {
          const selected =
            props.selectedScope.kind === "project" && props.selectedScope.projectId === project.id;
          const label = interpolateMessage(t.creationScopeLastActivity, {
            date: formatActivityDate(project.latestActivityAt),
          });
          // Card is a container, not a single button: the scope selection and
          // "enter project" are two distinct actions, and a <button> may not
          // nest a link. Selection stays aria-pressed; entering is a real <a>
          // so middle-click / open-in-new-tab keep working.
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
                  <span className="block truncate text-sm text-zinc-100" title={project.name}>
                    {project.name}
                  </span>
                  <span className="block truncate text-xs text-zinc-500" title={project.sceneLabel}>
                    {project.sceneLabel}
                  </span>
                  <span className="block truncate text-xs text-zinc-500">{label}</span>
                </span>
                {/* 可选/已选 status label removed by request (20260925): the
                    selected state is already shown by the card highlight +
                    aria-pressed; only inaccessible cards keep a status label. */}
                {!project.accessible && (
                  <span className="text-xs text-zinc-400">{t.creationScopeInaccessible}</span>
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
