/**
 * 创作方案的读侧投影：把持久化的版本化方案整理成 UI/API 直接可用的摘要视图。
 *
 * 数据通道：`dataObjects/creativePlanCommands` 的 `readCreativePlan`（事实来源）→ 本模块 →
 * 方案路由返回给前端。
 * 边界：只读，本模块的每个函数都从已存的方案信封推导，不修改任何状态、不补默认值。
 * 失败语义：`readCreativePlan` 的失败（工作区不存在、信封不合法）原样透出，本模块不吞错、
 * 不降级出空视图——调用方看到的就是「这个项目还没有可用的方案」。
 *
 * @see docs/backlogs/2026-09-06-unified-creation/D-backlog.md（D-01 计划保存读取与版本命令）
 */

import type { MarkArtLandDb } from "@markartland/db";
import type { PlanScenario } from "@markartland/shared";
import { type DomainResult, domainSuccess } from "./dataObjects/contracts";
import { type CreativePlanReadModel, readCreativePlan } from "./dataObjects/creativePlanCommands";

/** 方案摘要视图；字段与 `CreativePlanReadModel` 同名同义，`counts` 与 `gaps` 是本模块补的派生量。 */
export interface CreativePlanSummary {
  /** 方案信封的修订号；每次写入 +1，前端据此判断视图是否过期。 */
  revision: number;
  /** 方案所属场景，决定前端渲染哪套工作流。 */
  scenario: PlanScenario;
  /** 承载方案的工作区 id。 */
  workspaceId: string;
  /** 快照引用列表，原样透出，不在这里解析成路径。 */
  snapshotRefs: string[];
  /** 各部分条目数；由数组长度实时统计，不是持久化计数。 */
  counts: {
    facts: number;
    anchors: number;
    scenes: number;
    shots: number;
    groups: number;
    deliverables: number;
  };
  /** 交付物清单，去掉方案对象里的其他字段，避免前端拿到整份方案。 */
  deliverables: Array<{
    id: string;
    kind: string;
    /** 单集交付物所属集号；`null` 表示不分集（整片或多集共用）。 */
    episode: number | null;
    /** 变体标识；`null` 表示无变体。 */
    variant: string | null;
    /** 是否必交；必交交付物缺镜头会进 `gaps`。 */
    required: boolean;
    requiredShotIds: string[];
  }>;
  /** 必交镜头在方案里找不到的交付物，即「计划声称要交、但镜头没了」。 */
  gaps: Array<{ deliverableId: string; missingShotIds: string[] }>;
}

/**
 * 读方案摘要：条目数按数组长度现算，`gaps` 由交付物的必交镜头与方案镜头集合做差得到。
 * 入参 `projectId` 决定读哪个项目的工作区，隔离由 `readCreativePlan` 按项目查当前工作区保证。
 */
export function readCreativePlanSummary(
  db: MarkArtLandDb,
  projectId: string,
): DomainResult<CreativePlanSummary> {
  const read: DomainResult<CreativePlanReadModel> = readCreativePlan(db, projectId);
  if (!read.ok) return read;
  const model: CreativePlanReadModel = read.value;
  const plan = model.plan;
  const shotIds = new Set(plan.shots.map((shot) => shot.id));

  const deliverables = plan.deliverables.map((deliverable) => ({
    id: deliverable.id,
    kind: deliverable.kind,
    episode: deliverable.episode ?? null,
    variant: deliverable.variant ?? null,
    required: deliverable.required,
    requiredShotIds: [...deliverable.requiredShotIds],
  }));

  return domainSuccess({
    revision: model.revision,
    scenario: model.scenario,
    workspaceId: model.workspaceId,
    snapshotRefs: model.snapshotRefs,
    counts: {
      facts: plan.facts.length,
      anchors: plan.anchors.length,
      scenes: plan.story.scenes.length,
      shots: plan.shots.length,
      groups: plan.groups.length,
      deliverables: plan.deliverables.length,
    },
    deliverables,
    gaps: deliverables
      .map((deliverable) => ({
        deliverableId: deliverable.id,
        missingShotIds: deliverable.requiredShotIds.filter((id) => !shotIds.has(id)),
      }))
      .filter((gap) => gap.missingShotIds.length > 0),
  });
}
