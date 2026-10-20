/**
 * 历史库基础资产图片的补救恢复：只从持久化会话快照里找回证据齐全的那批图片路径。
 *
 * 数据通道：`agent_sessions.messages` 里的结构化工具快照 → 本模块 → `assets.generated_image_path`。
 * 恢复条件必须同时成立：快照带精确的资产 id、项目 id、成功状态和图片路径，且该路径在当前 Data Root 真实存在。
 * 边界：不按文件名、提示词或相似资产猜；不创建、移动、复制文件；会话快照只是证据，不是新媒体来源。
 * 幂等：只写图片路径为空的资产，重复运行返回 0；数据库异常直接抛出，不吞错。
 *
 * Legacy: 旧版把宿主绝对路径写进会话快照，且现场出现过资产图片路径丢失（2026-07-29，见
 * docs/designs/2026-07-28-旧数据读取兼容回归.md 的 D14）；为能打开这批旧项目而保留。
 * 等旧库恢复窗口结束（不再存在缺图片路径的历史资产）后删除；清偿条件待登记到
 * docs/designs/_map.md 债务台账。
 * 回归：`legacyAssetMediaRecovery.test.ts`（用真实旧表形状的历史行验证恢复与不重复恢复）。
 */
import { existsSync } from "node:fs";
import { type MuvkaDb, agentSessions, assets, dataPath, normalizeStoredRef } from "@muvka/db";
import { now } from "@muvka/shared";
import { and, eq } from "drizzle-orm";
import { hasExplicitAssetImageDeletion } from "./mediaCandidates";

/** 从会话快照里抽出的恢复证据：三个 id/路径字段一一对应当时的资产行。 */
interface LegacyAssetSnapshot {
  /** 基础资产 id，必须以 `ast_` 开头。 */
  id: string;
  /** 当时的项目 id，写回时用于二次校验归属。 */
  projectId: string;
  /** 当时的图片引用，可能是旧 Data Root 的绝对路径。 */
  generatedImagePath: string;
}

/**
 * 扫描所有会话快照，为能证明图片仍在的资产补回 `generated_image_path`，返回本轮恢复的资产数。
 *
 * 只有图片路径为空、且期望的数据文件在 Data Root 下真实存在的资产才会被写；
 * 写入时同时把生成状态置为 `succeeded`、清空 `errorReason`——路径存在即证明那次生成成功（设计 D14）。
 * 数据库异常直接抛出；本函数不做文件名或语义匹配，缺证据的资产保持原样。
 */
export function recoverLegacyAssetMediaFromSessionSnapshots(db: MuvkaDb): number {
  const snapshots = new Map<string, LegacyAssetSnapshot>();
  for (const session of db.select({ messages: agentSessions.messages }).from(agentSessions).all()) {
    collectSnapshots(session.messages, snapshots);
  }

  let recovered = 0;
  for (const snapshot of snapshots.values()) {
    const asset = db
      .select()
      .from(assets)
      .where(and(eq(assets.id, snapshot.id), eq(assets.projectId, snapshot.projectId)))
      .get();
    if (!asset || asset.generatedImagePath || hasExplicitAssetImageDeletion(asset.structured))
      continue;

    const path = normalizeSnapshotPath(snapshot.generatedImagePath);
    if (!path || !existsSync(dataPath(...path.split("/")))) continue;

    db.update(assets)
      .set({
        generatedImagePath: path,
        generationState: "succeeded",
        errorReason: null,
        updatedAt: now(),
      })
      .where(and(eq(assets.id, asset.id), eq(assets.projectId, asset.projectId)))
      .run();
    recovered += 1;
  }
  return recovered;
}

/**
 * 递归收集会话里的结构化快照。消息内容可以是嵌套对象、数组或内嵌 JSON 字符串，
 * 所以遇字符串就试着 `JSON.parse` 再继续；普通对话文本解析失败即当作非快照跳过。
 * 同一资产 id 出现多条快照时后扫描到的覆盖先前的（`Map` 写入顺序即遍历顺序）。
 */
function collectSnapshots(value: unknown, snapshots: Map<string, LegacyAssetSnapshot>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectSnapshots(item, snapshots);
    return;
  }
  if (!value || typeof value !== "object") return;

  const record = value as Record<string, unknown>;
  if (
    typeof record.id === "string" &&
    record.id.startsWith("ast_") &&
    typeof record.projectId === "string" &&
    typeof record.generatedImagePath === "string" &&
    record.generationState === "succeeded"
  ) {
    snapshots.set(record.id, {
      id: record.id,
      projectId: record.projectId,
      generatedImagePath: record.generatedImagePath,
    });
  }
  for (const item of Object.values(record)) {
    if (typeof item !== "string") {
      collectSnapshots(item, snapshots);
      continue;
    }
    try {
      collectSnapshots(JSON.parse(item), snapshots);
    } catch {
      // 普通对话文本不是结构化状态快照。
    }
  }
}

/**
 * 把快照里的旧路径规范成 data ref，并收窄到 `storage/images/` 下；不符合的返回 `null`。
 *
 * `normalizeStoredRef` 对 Data Root 之外的绝对路径是抛错而不是返回空，所以这里包一层：
 * 越界只当作「没有可用证据」跳过，不让一条坏快照打断整轮恢复。
 */
function normalizeSnapshotPath(value: string): string | null {
  try {
    const normalized = normalizeStoredRef(value);
    return normalized?.startsWith("storage/images/") ? normalized : null;
  } catch {
    return null;
  }
}
