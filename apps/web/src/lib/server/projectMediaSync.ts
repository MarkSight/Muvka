/**
 * 把项目的生产图片（角色、场景、道具、派生变体与分镜图）登记成媒体版本，供连贯性准入读内容哈希。
 *
 * 背景：连贯性编译要求每个必需引用都有「媒体版本 + sha256」；资产图生成只写资产行，不写版本。
 * 版本过去只会在首页素材库「项目」标签被打开时顺带登记，没打开过的项目里，带引用的分镜 / 视频
 * 生成一律 `reference_unavailable`，且界面毫无线索。本函数让生成链路在资产出图后主动登记。
 * 边界：只调用 `syncProjectProductionMedia` 的 owner 命令，幂等增量；失败只会少登记，不抛错，
 * 由调用方决定是否忽略。项目没有所有者或作用域建不出来时什么都不做。
 */
import type { MarkArtLandDb } from "@markartland/db";
import { resolveCreationScope } from "./dataObjects/creationThreadCommands";
import {
  registerStoryboardImageVersions,
  syncProjectProductionMedia,
} from "./dataObjects/projectProductionMedia";
import { resolveOwnerIdForProject } from "./providerConfigResolution";

export function ensureProjectProductionMediaVersions(db: MarkArtLandDb, projectId: string): void {
  const ownerUserId = resolveOwnerIdForProject(db, projectId);
  if (!ownerUserId) return;
  const scope = resolveCreationScope(db, ownerUserId, { kind: "project", projectId });
  if (!scope.ok) return;
  syncProjectProductionMedia(db, { projectId, scopeId: scope.value.id, ownerUserId });
  registerStoryboardImageVersions(db, { projectId, ownerUserId });
}
